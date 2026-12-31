import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { WebCost, WebCostDay, WebCostModel, WebCostPlace, WebCostSplit, WebCostTask, WebCostTurn } from "../src/web/protocol.js";
import { addDays, bin, calendarStart, calendarWeeks, comparison, costHash, costView, cronLines, modelLine, modelRows, monthLabels, partOf, placeName, shareText, spanOf, taskLines, turnLines, turnTitle, usd,
  versusTypical, weekday } from "../web/src/cost.js";
import { Columns, Est, Heatmap } from "../web/src/cost-charts.js";
import { ModelList, type OpenModels } from "../web/src/cost-models.js";
import { MadeOf } from "../web/src/cost-parts.js";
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

  it("names the models that did most of the work in one line", () => {
    expect(modelLine(costOf([model("claude-opus-5-5", 60), model("claude-haiku-5-5", 39.5), model("claude-sonnet-5-5", 0.5)]), 3)).toBe("Opus 5.5 60% · Haiku 5.5 40%");
    expect(modelLine(costOf([]), 3)).toBe("");
  });

  it("says a small share is under 1%, and 0% only of nothing", () => {
    expect([shareText(1, 3), shareText(0.1, 100), shareText(0, 100), shareText(0, 0)]).toEqual(["33%", "<1%", "0%", "0%"]);
  });
});

describe("Cost page helpers", () => {
  it("sits with what is running, between Cron and Machine", () => {
    expect(STUDY_PAGES.slice(STUDY_PAGES.indexOf("cron"), STUDY_PAGES.indexOf("cron") + 3)).toEqual(["cron", "cost", "machine"]);
  });

  it("keeps the time picked and the place open in the address, and reads both back", () => {
    const today = "2026-11-15", place = "Zm9v-_YmFy0123456789abcdefghijklmnopqrstuvw";
    for (const view of [{ period: "today", place: null }, { period: "7", place: null }, { period: "30", place }, { period: "2026-11-02", place }, { period: "today", place }] as const) {
      const hash = costHash(view);
      expect(viewFromHash(hash), hash).toBe("cost");
      expect(costView(focusFromHash(hash), today), hash).toEqual(view);
    }
    expect(costHash({ period: "today", place: null })).toBe("#study/cost");
  });

  it("opens on the day the address names, unless it is not a real past day", () => {
    const period = (focus: string | null) => costView(focus, "2026-11-15").period;
    expect(period("2026-11-02")).toBe("2026-11-02");
    for (const other of ["2026-11-15", "2026-11-16", "2026-02-30", "cron-job-1", "", null]) expect(period(other), String(other)).toBe("today");
  });

  it("spans a day, or 7 or 30 days up to today", () => {
    expect((["today", "7", "30", "2026-11-02"] as const).map((period) => spanOf(period, "2026-11-15")))
      .toEqual([["2026-11-15", "2026-11-15"], ["2026-11-09", "2026-11-15"], ["2026-10-17", "2026-11-15"], ["2026-11-02", "2026-11-02"]]);
  });

  it("says a month over the week it starts in, and leaves the first week's out where the next one starts another", () => {
    const labels = (today: string) => monthLabels(calendarWeeks(Array.from({ length: 80 }, (_, i) => dayOf(addDays(today, i - 79), 1)), today));
    // Ten weeks from Monday, October 26: "Oct" would run into "Nov" over the next column.
    expect(labels("2026-12-31")).toEqual([null, "Nov", null, null, null, null, "Dec", null, null, null]);
    expect(labels("2026-11-15")).toEqual(["Sep", null, null, null, "Oct", null, null, null, "Nov", null]);
  });

  it("compares a day with a typical one, and 7 or 30 days with as many before them only where all of those were recorded", () => {
    const days = Array.from({ length: 40 }, (_, i) => dayOf(addDays("2026-11-15", i - 39), 10));
    const calendar = { days, glance: { typicalDay: { costUsd: 10, days: 30 } } } as unknown as WebCost;
    const cost = (from: string, costUsd: number) => ({ from, totals: { costUsd } }) as WebCost;
    expect(comparison("today", cost("2026-11-15", 17), calendar)).toBe("1.7× a typical day");
    expect(comparison("7", cost("2026-11-09", 91), calendar)).toBe("30% more than the 7 days before");
    expect(comparison("7", cost("2026-11-09", 35), calendar)).toBe("50% less than the 7 days before");
    expect(comparison("7", cost("2026-11-09", 71), calendar)).toBe("About the same as the 7 days before");
    expect(comparison("30", cost("2026-10-17", 300), calendar)).toBeUndefined();
    expect(comparison("7", cost("2026-11-09", 91), { ...calendar, days: days.map((d) => d.date === "2026-11-05" ? { ...d, overcounted: true } : d) })).toBeUndefined();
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
    // Under a hundred dollars in all, parts to the cent, so they are seen to add up.
    expect([partOf(12.5, 99), partOf(12.5, 100)]).toEqual(["$12.50", "$13"]);
    expect([bin(0), bin(10), bin(60), bin(250)]).toEqual([0, 1, 3, 5]);
    expect([versusTypical(87, 52), versusTypical(30, 50), versusTypical(50, 52), versusTypical(5, undefined)])
      .toEqual(["1.7× a typical day", "40% below a typical day", "About a typical day", undefined]);
  });

  it("names a turn by its trigger, else by what started it, with its time in one day and its date in more", () => {
    expect(turnTitle(turn({ trigger: "Should I create the GitHub repo?" }))).toBe("Should I create the GitHub repo?");
    expect(turnTitle(turn({ category: "scheduled", source: "cron", jobName: "Morning brief" }))).toBe("Morning brief");
    expect(turnTitle(turn({ category: "background", source: "background" }))).toBe("Background work finished");
    const topTurns = [turn({ ts: Date.parse("2026-11-15T09:05:00Z"), trigger: "Hello", costUsd: 2 })];
    expect(turnLines({ topTurns, days: [dayOf("2026-11-15", 2)], timeZone: "UTC" })).toMatchObject([{ name: "Hello", detail: "9:05 AM", value: 2 }]);
    expect(turnLines({ topTurns, days: [dayOf("2026-11-14", 0), dayOf("2026-11-15", 2)], timeZone: "UTC" })).toMatchObject([{ detail: "Nov 15" }]);
  });

  it("names places, sub-sessions and jobs in words, never by an id, and the lines add up to what they are of", () => {
    const place = (kind: WebCostPlace["kind"], label = "Server's word") => placeName({ kind, label });
    expect([place("main"), place("other"), place("cleared"), place("project", "House move"), place("group", "Book club")])
      .toEqual(["Main conversation", "Other conversations", "Cleared sub-sessions", "House move", "Book club"]);
    expect([place("project", ""), place("space", ""), place("group", "")]).toEqual(["Project", "Space", "Group chat"]);
    const task = (id: string, costUsd: number, title?: string): WebCostTask => ({ id, label: `${id} · x`, ...(title ? { title } : {}), costUsd, selfCostUsd: costUsd, relayCostUsd: 0, turns: 1 });
    const lines = taskLines({ tasks: { list: [task("s4", 5), task("s2", 3, "Compare the movers"), task("s9", 1)], selfCostUsd: 9, relayCostUsd: 0, unattributedRelayCostUsd: 0.5 } });
    expect(lines.map(({ name, value }) => [name, value])).toEqual([["Compare the movers", 3], ["2 with their records cleared", 6], ["For several at once", 0.5]]);
    expect(cronLines({ crons: [{ jobId: "j1", name: "Morning brief", costUsd: 2, runs: 3 }, { jobId: null, name: "Old reminder", costUsd: 1, runs: 1 }, { jobId: null, name: "Other scheduled", costUsd: 1, runs: 1 }] }).map(({ name, detail }) => [name, detail]))
      .toEqual([["Morning brief", "3 runs"], ["Old reminder", "1 run"], ["Scheduled turn", "1 run"]]);
  });
});

describe("Cost charts", () => {
  it("rings the days of a longer range, and marks no day of it as picked", () => {
    const days = Array.from({ length: 10 }, (_, i) => dayOf(addDays("2026-11-06", i), 5));
    const html = renderToStaticMarkup(createElement(Heatmap, { days, today: "2026-11-15", selected: "", range: ["2026-11-09", "2026-11-15"], onSelect: () => {} }));
    expect(html.match(/ring-1 /g)).toHaveLength(7);
    expect(html).not.toContain('aria-pressed="true"');
  });

  it("says what a total is made of, leaving out what cost nothing", () => {
    const html = renderToStaticMarkup(createElement(MadeOf, { split: { you: 12.25, background: 0, scheduled: 1.5, tasks: 4 } }));
    expect([...html.matchAll(/<li.*?<\/li>/g)].map(([li]) => [...li.matchAll(/>([^<]+)/g)].map(([, text]) => text).join("").trim())).toEqual(["Conversation $12.25", "Scheduled $1.50", "Sub-sessions $4.00"]);
  });

  it("fills the bar with shares of the total, however little that is", () => {
    const html = renderToStaticMarkup(createElement(MadeOf, { split: { you: 0.3, background: 0, scheduled: 0, tasks: 0.2 } }));
    const grows = [...html.matchAll(/flex-grow:([\d.]+)/g)].map(([, grow]) => Number(grow));
    expect(grows).toEqual([expect.closeTo(60, 6), expect.closeTo(40, 6)]);
  });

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
    const html = renderToStaticMarkup(createElement(Columns, { label: "Cost by hour", columns: [{ key: "9", label: "9", title: "9:00–10:00", parts: [4, 1, 0] }, { key: "10", label: "10", title: "10:00–11:00", parts: [0, 0, 0] }],
      colors: ["red", "green", "blue"], names: ["You", "Background", "Scheduled"] }));
    expect(html).toContain('aria-label="9:00–10:00: $5.00"');
    expect(html).toContain('aria-label="10:00–11:00: $0"');
    expect(html.match(/class="bar /g)).toHaveLength(2);
  });

  it("sits the lowest positive segment flush on the axis even when series 0 is zero", () => {
    const html = renderToStaticMarkup(createElement(Columns, { label: "Cost by hour", columns: [{ key: "9", label: "9", title: "9:00–10:00", parts: [0, 5, 2] }],
      colors: ["red", "green", "blue"], names: ["You", "Background", "Scheduled"] }));
    const bars = [...html.matchAll(/<span class="bar [^"]*" style="([^"]*)"/g)].map(([, s]) => s);
    expect(bars).toHaveLength(2);
    expect(bars[0]).toContain("margin-bottom:0");
    expect(bars[1]).toContain("margin-bottom:2px");
  });

  it("grows each column as one piece from the axis (its parts do not grow each on their own, floating free)", () => {
    const host = renderToStaticMarkup(createElement(Columns, { label: "Cost by hour", columns: [{ key: "9", label: "9", title: "9:00–10:00", parts: [4, 1, 2] }, { key: "10", label: "10", title: "10:00–11:00", parts: [3, 0, 0] }],
      colors: ["red", "green", "blue"], names: ["You", "Background", "Scheduled"] }));
    expect(host.match(/data-slot="column-stack" class="vgrow /g)).toHaveLength(2);
    expect(host.match(/\bvgrow\b/g)).toHaveLength(2);
    // The parts sit inside the growing stack.
    expect(host).toMatch(/data-slot="column-stack"[^>]*>(<span class="bar [^>]*><\/span>){3}<\/span>/);
  });

  it("marks an estimate with a chip that is a fill, with no edge", () => {
    const classes = /class="([^"]*)"/.exec(renderToStaticMarkup(createElement(Est)))![1].split(" ");
    expect(classes).toContain("bg-fill");
    expect(classes.filter((name) => /^(?:border|ring|shadow)/.test(name))).toEqual([]);
  });
});
