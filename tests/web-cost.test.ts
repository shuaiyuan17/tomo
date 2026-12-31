import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { SpaceStore } from "../src/spaces/store.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { webSessionId } from "../src/web/owner.js";
import { usageDataDir } from "../src/usage/dir.js";
import type { WebCost } from "../src/web/protocol.js";
import type { UsageLedgerRow } from "../src/usage/ledger.js";
import { startWebService, type WebService } from "./helpers/web-http.js";

let root: string;
let usage: string;
let web: WebService;
let data: WebData;
let now: number;
const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
const call = (path: string) => web.get(path);

const row = (ts: string | number, costUsd: number, extra: Partial<UsageLedgerRow> = {}): UsageLedgerRow => ({
  v: 1, ts: typeof ts === "string" ? Date.parse(ts) : ts, sessionKey: "dm:owner", source: "owner", costUsd,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 }, ...extra,
});

beforeEach(async () => {
  now = Date.parse("2026-11-15T12:00:00-08:00");
  root = mkdtempSync(join(tmpdir(), "tomo-web-cost-"));
  usage = usageDataDir(root);
  mkdirSync(usage, { recursive: true });
  const sessionsDir = join(root, "sessions"); const sdkSessionsDir = join(root, "sdk");
  const workspaceDir = join(root, "workspace");
  // The owner's clock is on his people record: Tokyo, not this machine's.
  mkdirSync(join(workspaceDir, "memory", "people"), { recursive: true });
  writeFileSync(join(workspaceDir, "memory", "people", "owner.md"), "---\nname: owner\ntimezone: Asia/Tokyo\n---\n");
  const assetsDir = join(root, "assets"); mkdirSync(assetsDir, { recursive: true });
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
  const store = new SessionStore(sessionsDir, 20, sdkSessionsDir);
  store.touchSession("dm:owner");
  store.touchSession("telegram:-1"); store.setChatTitle("telegram:-1", "Test group");
  web = await startWebService({ now: () => now, assetsDir,
    data: data = new WebData({ sessionsDir, sdkSessionsDir, owner, tomoHome: root, workspaceDir }),
    rpc: async () => ({ snapshot: {}, replay: null }) });
});
afterEach(async () => { await web?.close(); rmSync(root, { recursive: true, force: true }); });

describe("GET /api/v1/cost", () => {
  it("answers in the owner's zone with sessions named as the browser knows them, plus the quota bar", async () => {
    writeFileSync(join(usage, "2026-11.ndjson"), [
      // 23:30 on Nov 13 in Los Angeles is Nov 14 in Tokyo.
      row("2026-11-13T23:30:00-08:00", 2, { trigger: "plan my trip", tools: 3, durationMs: 4000 }),
      row("2026-11-14T10:00:00+09:00", 1, { sessionKey: "telegram:-1", source: "group" }),
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(usage, "limits.ndjson"), [
      { v: 1, ts: "2026-11-15T01:00:00.000Z", source: "oauth-usage", windows: [{ window: "seven_day", label: "Weekly", group: "weekly", percent: 61, resetsAt: "2026-11-17T00:00:00.000Z", status: "normal", active: true }] },
      { v: 1, ts: "2026-11-15T02:00:00.000Z", source: "rate-limit-event", windows: [{ window: "five_hour", percent: 12 }] },
    ].map((s) => JSON.stringify(s)).join("\n") + "\n");
    const res = await call("/api/v1/cost?from=2026-11-14&to=2026-11-15");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(res.text) as WebCost;
    expect(body).toMatchObject({ from: "2026-11-14", to: "2026-11-15", timeZone: "Asia/Tokyo" });
    expect(body.days.map((d) => d.costUsd)).toEqual([3, 0]);
    expect(body.sessions).toEqual([
      expect.objectContaining({ id: webSessionId("dm:owner"), label: "owner (DM)", kind: "dm", costUsd: 2 }),
      expect.objectContaining({ id: webSessionId("telegram:-1"), label: "Test group", kind: "group", costUsd: 1 }),
    ]);
    expect(body.topTurns[0]).toMatchObject({ trigger: "plan my trip", tools: 3, durationMs: 4000, session: { label: "owner (DM)" } });
    expect(body.limits).toEqual({ sampledAt: "2026-11-15T01:00:00.000Z", source: "oauth-usage",
      windows: [{ window: "seven_day", label: "Weekly", group: "weekly", percent: 61, resetsAt: "2026-11-17T00:00:00.000Z", status: "normal" }] });
  });

  it("names a sub-session's turns by its title, and by the word when the task table is unreadable", async () => {
    writeFileSync(join(usage, "2026-11.ndjson"), [
      row("2026-11-14T10:00:00+09:00", 4, { sessionKey: "task:s3", source: "system" }),
      row("2026-11-14T11:00:00+09:00", 1, { sessionKey: "task:s9", source: "system" }),
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(join(root, "data", "subsessions.json"), "{ not json");
    const labels = async () => (JSON.parse((await call("/api/v1/cost?from=2026-11-14&to=2026-11-15")).text) as WebCost).sessions.map((s) => [s.label, s.kind]);
    expect(await labels()).toEqual([["Task", "task"], ["Task", "task"]]);
    rmSync(join(root, "data", "subsessions.json"));
    const tasks = new SubsessionStore(join(root, "data", "subsessions.json"));
    for (const title of ["One", "Two", "Fix CI"]) tasks.create({ parentKey: "dm:owner", title, brief: "b", model: "opus" });
    expect(await labels()).toEqual([["Fix CI", "task"], ["Task", "task"]]);
  });

  it("defaults to the last 30 days and refuses a bad range", async () => {
    const body = JSON.parse((await call("/api/v1/cost")).text) as WebCost;
    expect([body.from, body.to, body.days.length, body.limits, body.recordedSince]).toEqual(["2026-10-18", "2026-11-16", 30, null, null]);
    for (const query of ["from=2026-11-15&to=2026-11-01", "from=2026-02-30&to=2026-03-01", "from=2025-01-01&to=2026-11-15", "from=x", "top=500"]) {
      const res = await call(`/api/v1/cost?${query}`);
      expect([query, res.status, res.text]).toEqual([query, 400, '{"error":"invalid_range"}']);
    }
  });

  it("keeps one reader across requests, and a row appended to the current month is in the next answer", async () => {
    // The per-file cache itself is unit-tested ("LedgerReader cache" in usage-cost-report.test.ts);
    // here: the route holds one reader (a new one per request would read every file again) and it stays fresh.
    writeFileSync(join(usage, "2026-11.ndjson"), [row("2026-11-14T10:00:00+09:00", 1), row("2026-11-14T11:00:00+09:00", 2)].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const turns = async () => (JSON.parse((await call("/api/v1/cost?from=2026-11-14&to=2026-11-15")).text) as WebCost).totals.turns;
    const reader = () => (data as unknown as { ledger?: object }).ledger;
    expect(reader()).toBeUndefined();
    expect(await turns()).toBe(2);
    const first = reader();
    expect(first).toBeDefined();
    appendFileSync(join(usage, "2026-11.ndjson"), JSON.stringify(row("2026-11-15T09:00:00+09:00", 3)) + "\n");
    expect(await turns()).toBe(3);
    expect(reader()).toBe(first);
  });

  it("refuses a forged cookie before reading anything", async () => {
    // No cookie, or no same-origin header: the gate tests in web-http.test.ts.
    writeFileSync(join(usage, "2026-11.ndjson"), JSON.stringify(row("2026-11-14T10:00:00+09:00", 5, { trigger: "private words" })) + "\n");
    const forged = await web.get("/api/v1/cost", { cookie: `tomo_web=${"0".repeat(64)}.${now + 1000}.${"0".repeat(64)}` });
    expect([forged.status, forged.text]).toEqual([401, '{"error":"authentication_required"}']);
    expect((data as unknown as { ledger?: object }).ledger).toBeUndefined();
    expect((await call("/api/v1/cost")).status).toBe(200);
  });
});

describe("GET /api/v1/cost, place by place", () => {
  const RANGE = "from=2026-11-01&to=2026-11-15";
  const at = (day: number, hour = 10) => `2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00+09:00`;
  const GROUP = "telegram:-1";
  const write = (rows: UsageLedgerRow[], file = "2026-11.ndjson") => {
    writeFileSync(join(usage, file), rows.map((r) => JSON.stringify(r) + "\n").join(""));
    // The reader takes a file that grew as added to, and these are written over.
    (data as unknown as { ledger?: object }).ledger = undefined;
  };
  const read = async (query = RANGE) => JSON.parse((await call(`/api/v1/cost?${query}`)).text) as WebCost;
  const places = (cost: WebCost) => cost.places!.map((p) => [p.label, p.kind, p.costUsd] as const);
  const task = (id: string, day: number, costUsd: number, extra: Partial<UsageLedgerRow> = {}) => row(at(day), costUsd, { sessionKey: `task:${id}`, source: "task", taskId: id, ...extra });
  const relay = (id: string, day: number, key: string, costUsd = 0) => row(at(day, 20), costUsd, { sessionKey: key, source: "task-relay", taskId: id });
  let spaces: SpaceStore;
  let tasks: SubsessionStore;
  beforeEach(() => {
    spaces = new SpaceStore(root);
    spaces.create("House move", undefined, "", true);
    spaces.create("French practice");
    mkdirSync(join(root, "data"), { recursive: true });
    tasks = new SubsessionStore(join(root, "data", "subsessions.json"));
  });

  it("adds up to the total: every conversation with the sub-sessions it started, cloud tasks apart", async () => {
    tasks.create({ parentKey: "space:c1", title: "Compare the movers", brief: "b" });
    tasks.create({ parentKey: GROUP, title: "Book the hut", brief: "b" });
    write([
      row(at(2), 1), row(at(2), 0.5, { source: "heartbeat" }), row(at(3), 2, { sessionKey: "space:c1" }), row(at(3), 0.25, { sessionKey: "space:c2" }),
      row(at(4), 3, { sessionKey: GROUP, source: "group" }), row(at(4), 0.125, { sessionKey: "telegram:77", source: "owner" }),
      task("s1", 5, 4, { parentKey: "space:c1" }), relay("s1", 5, "space:c1", 0.5), task("s2", 6, 5, { parentKey: GROUP }),
      task("s1", 7, 100, { parentKey: "space:c1", cloud: true }),
    ]);
    const cost = await read();
    expect(places(cost)).toEqual([["Test group", "group", 8], ["House move", "project", 6.5], ["Main conversation", "main", 1.5], ["French practice", "space", 0.25], ["Other conversations", "other", 0.125]]);
    expect(cost.places!.reduce((sum, p) => sum + p.costUsd, 0)).toBe(cost.totals.costUsd);
    expect(cost.cloud).toEqual({ costUsd: 100, list: [{ id: "s1", label: expect.any(String), title: "Compare the movers", costUsd: 100 }] });
    expect(cost.groups).toEqual([expect.objectContaining({ label: "Test group", costUsd: 8 })]);
  });

  it("answers for one place alone, whose figures are its row's, and refuses an id nothing was spent under", async () => {
    tasks.create({ parentKey: "space:c1", title: "Compare the movers", brief: "b" });
    write([row(at(2), 1, { trigger: "mine" }), row(at(3), 2, { sessionKey: "space:c1", trigger: "the project's" }), task("s1", 5, 4, { parentKey: "space:c1" }), row(at(5), 3, { sessionKey: GROUP, source: "group" })]);
    const all = await read();
    for (const place of all.places!) {
      const one = await read(`${RANGE}&place=${place.id}`);
      expect([one.totals.costUsd, one.days.reduce((sum, d) => sum + d.costUsd, 0), one.places], place.label).toEqual([place.costUsd, place.costUsd, [place]]);
    }
    const project = await read(`${RANGE}&place=${all.places!.find((p) => p.kind === "project")!.id}`);
    expect(project.tasks.list).toEqual([expect.objectContaining({ id: "s1", title: "Compare the movers", costUsd: 4 })]);
    expect(project.topTurns.map((t) => t.trigger)).toEqual([undefined, "the project's"]);
    expect(project.groups).toEqual([]);
    // Nothing spent in the range is an answer of nothing; an id that was never a place is refused.
    const group = all.places!.find((p) => p.kind === "group")!.id;
    expect((await read(`from=2026-11-14&to=2026-11-15&place=${group}`)).totals.costUsd).toBe(0);
    for (const id of ["nonsense", "space:c1", webSessionId("space:c9"), "%00"]) {
      const res = await call(`/api/v1/cost?place=${id}`);
      expect([id, res.status, res.text]).toEqual([id, 404, '{"error":"place_not_found"}']);
    }
  });

  it("leaves a moved task's cost where it was when it was spent; an old row goes by the next one that says, then by the task's record", async () => {
    tasks.create({ parentKey: "space:c1", title: "Compare the movers", brief: "b" });
    // Moved to the project after s1's second day: what it had spent stays, the row from before owners were recorded included.
    const rows = [task("s1", 1, 0.5), task("s1", 2, 4, { parentKey: "dm:owner" }), task("s1", 3, 1, { parentKey: "space:c1" }), task("s1", 4, 0.25)];
    write(rows);
    expect(places(await read())).toEqual([["Main conversation", "main", 4.5], ["House move", "project", 1.25]]);
    // An old row followed only by the turn that passed its report on, before the move.
    write([task("s1", 1, 0.5), relay("s1", 2, "dm:owner")]);
    expect(places(await read())).toEqual([["Main conversation", "main", 0.5]]);
    // The rows need not be in the file in the order they happened.
    write([...rows].reverse());
    expect(places(await read())).toEqual([["Main conversation", "main", 4.5], ["House move", "project", 1.25]]);
  });

  it("places an old row whose task has no record left by who passed its report on then, else with the cleared ones", async () => {
    write([
      task("s50", 2, 4), relay("s50", 2, "space:c1"),
      // Moved between two reports: each part by the report that came after it.
      task("s51", 2, 8), relay("s51", 3, GROUP), task("s51", 4, 16), relay("s51", 5, "space:c2"), task("s51", 6, 32),
      task("s52", 2, 2),
    ]);
    const cost = await read();
    expect(places(cost)).toEqual([["French practice", "space", 48], ["Test group", "group", 8], ["House move", "project", 4], ["Cleared sub-sessions", "cleared", 2]]);
    expect(cost.tasks.list.every((t) => !("title" in t))).toBe(true);
    // The report can be after the range asked for, in the next month's file.
    write([task("s60", 1, 1, { ts: Date.parse("2026-10-20T10:00:00+09:00") })], "2026-10.ndjson");
    write([relay("s60", 2, "space:c1")]);
    expect(places(await read("from=2026-10-19&to=2026-10-21"))).toEqual([["House move", "project", 1]]);
  });

  it("gives a renamed space its name now, and keeps a deleted one as a row of its own, marked", async () => {
    write([row(at(2), 1, { sessionKey: "space:c1" }), row(at(2), 2, { sessionKey: "space:c2" })]);
    spaces.update("c1", { title: "New flat", icon: "🏠" });
    spaces.remove("c2");
    expect((await read()).places).toEqual([
      { id: webSessionId("space:c2"), kind: "space", label: "French practice", deleted: true, costUsd: 2 },
      { id: webSessionId("space:c1"), kind: "project", label: "New flat", icon: "🏠", costUsd: 1 },
    ]);
  });

  it("still answers, and still adds up, when the list of spaces cannot be read", async () => {
    write([row(at(2), 1, { sessionKey: "space:c1" }), row(at(2), 2)]);
    writeFileSync(join(root, "data", "spaces", "spaces.json"), "{ not json");
    expect(places(await read())).toEqual([["Main conversation", "main", 2], ["", "space", 1]]);
  });

  it("counts the owner's chat from before it had a key of its own as the main conversation", async () => {
    write([row(at(2), 1), row(at(2), 2, { sessionKey: "telegram:test-owner" })]);
    expect(places(await read())).toEqual([["Main conversation", "main", 3]]);
  });

  it("reads far enough back for who had an old row's task: the month before the range, and the last 30 days whatever the range", async () => {
    // Both on September 1 in Tokyo, in the file of the month before: a file goes by the machine's clock.
    write([{ ...task("s60", 1, 1), ts: Date.parse("2026-09-01T01:00:00+09:00") }, { ...relay("s60", 1, "space:c1"), ts: Date.parse("2026-09-01T02:00:00+09:00") }], "2026-08.ndjson");
    expect(places(await read("from=2026-09-01&to=2026-09-02"))).toEqual([["House move", "project", 1]]);
    write([{ ...task("s61", 1, 2), ts: Date.parse("2026-10-20T10:00:00+09:00") }, { ...relay("s61", 1, "space:c1"), ts: Date.parse("2026-10-20T20:00:00+09:00") }], "2026-10.ndjson");
    write([row(at(15), 1, { sessionKey: "space:c1" })]);
    const today = await read(`from=2026-11-15&to=2026-11-15&place=${webSessionId("space:c1")}`);
    expect([today.totals.costUsd, today.glance.last30.costUsd]).toEqual([1, 3]);
  });

  it("knows a place only the history rebuilt from the activity log was spent in", async () => {
    const old = row("2026-09-01T10:00:00+09:00", 1, { sessionKey: "telegram:-9", source: "group" });
    writeFileSync(join(usage, "ledger-started.json"), JSON.stringify({ v: 1, startedAt: Date.parse("2026-10-01T00:00:00Z") }));
    write([old], "backfill.ndjson");
    expect((await read(`from=2026-09-01&to=2026-09-01&place=${webSessionId("telegram:-9")}`)).totals.costUsd).toBe(1);
  });

  it("lists other conversations and cleared sub-sessions last, whatever they cost, and leaves a name nobody gave empty", async () => {
    write([task("s70", 2, 50), row(at(2), 40, { sessionKey: "telegram:77", source: "owner" }), row(at(2), 1), row(at(2), 0.5, { sessionKey: "telegram:-9", source: "group" })]);
    expect(places(await read())).toEqual([["Main conversation", "main", 1], ["", "group", 0.5], ["Other conversations", "other", 40], ["Cleared sub-sessions", "cleared", 50]]);
  });

  it("sets a group's daily cap beside what it spent today; one place alone has no other's groups or cloud tasks", async () => {
    vi.spyOn(data as unknown as { groupDailyBudgets: () => Promise<Map<string, number>> }, "groupDailyBudgets").mockResolvedValue(new Map([[GROUP, 5], ["telegram:-9", 2]]));
    write([row(at(2), 3, { sessionKey: GROUP, source: "group" }), row("2026-11-16T03:00:00+09:00", 0.5, { sessionKey: GROUP, source: "group" }), row(at(2), 1),
      task("s1", 3, 100, { parentKey: "space:c1", cloud: true }), task("s2", 3, 20, { parentKey: GROUP, cloud: true })]);
    const range = "from=2026-11-01&to=2026-11-16";
    const group = (await read(range)).places!.find((p) => p.kind === "group")!;
    expect(group).toMatchObject({ costUsd: 3.5, budget: { todayUsd: 0.5, dailyUsd: 5 } });
    const own = await read(`${range}&place=${group.id}`), main = await read(`${range}&place=${webSessionId("dm:owner")}`);
    expect([own.places, own.groups!.length, own.cloud.costUsd]).toEqual([[group], 1, 20]);
    expect([main.groups, main.cloud]).toEqual([[], { costUsd: 0, list: [] }]);
  });

  it("keeps sub-sessions out of the costliest turns when asked to, and in as before when not", async () => {
    write([row(at(2), 1, { trigger: "mine" }), task("s1", 2, 9), relay("s1", 2, "dm:owner", 3)]);
    expect((await read()).topTurns.map((t) => t.costUsd)).toEqual([9, 3, 1]);
    expect((await read(`${RANGE}&topTasks=0`)).topTurns.map((t) => t.costUsd)).toEqual([1]);
    expect((await call(`/api/v1/cost?${RANGE}&topTasks=x`)).status).toBe(400);
  });
});

// A wall-clock budget: meaningful on a quiet machine, flaky on a loaded test
// worker, and about a second of setup. Run it on purpose: TOMO_PERF=1 npx vitest run tests/web-cost.test.ts
describe.skipIf(!process.env.TOMO_PERF)("GET /api/v1/cost performance", () => {
  it("answers a year of ledger (~36k rows, live-row shape) in under 200 ms", async () => {
    // A year to Nov 15, 100 turns a day, rows shaped like live ones: per-model split and snapshot.
    const models = (n: number) => ({
      "claude-opus-5-5": { input: 10 * n, output: 500 * n, cacheRead: 90_000 * n, cacheCreated: 2_000 * n, cacheCreated5m: 0, cacheCreated1h: 2_000 * n, thinking: 300 * n, webSearch: 0, costUsd: 0.4 * n, costBasis: "list" },
      "claude-haiku-4-5": { input: 1_000 * n, output: 50 * n, cacheRead: 0, cacheCreated: 0, webSearch: 0, costUsd: 0.01 * n },
    });
    const sources = ["owner", "owner", "group", "cron", "heartbeat", "background", "system"] as const;
    const byMonth = new Map<string, string[]>();
    const end = Date.parse("2026-11-15T00:00:00Z");
    const start = end - 365 * 86_400_000;
    let i = 0;
    for (let ts = start; ts < end; ts += 864_000, i++) {
      const source = sources[i % sources.length];
      const r = row(ts, 0.41 + (i % 13) * 0.07, {
        source, sessionKey: source === "group" ? "telegram:-1" : "dm:owner",
        ...(source === "cron" ? { jobId: `job${i % 9}`, jobName: `job-${i % 9}` } : {}),
        trigger: "a message of some length that the owner sent to start this turn, clipped to 80", durationMs: 30_000, durationApiMs: 20_000, numTurns: 6, tools: 5,
        models: models(1), sdkSessionId: "0f8c2b1e-4a7d-4e2b-9c1a-5d6e7f8a9b0c",
        snapshot: { sdkSessionId: "0f8c2b1e-4a7d-4e2b-9c1a-5d6e7f8a9b0c", totalCostUsd: 0.41 * i, tokens: { input: i, output: i, cacheRead: i, cacheCreated: i },
          models: { "claude-opus-5-5": models(i)["claude-opus-5-5"], "claude-haiku-4-5": models(i)["claude-haiku-4-5"] } } as never,
      });
      const d = new Date(ts);
      const file = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}.ndjson`;
      if (!byMonth.has(file)) byMonth.set(file, []);
      byMonth.get(file)!.push(JSON.stringify(r));
    }
    for (const [file, lines] of byMonth) writeFileSync(join(usage, file), lines.join("\n") + "\n");
    expect(i).toBeGreaterThanOrEqual(36_000);

    const timed = async () => {
      const t = performance.now();
      const res = await call("/api/v1/cost?from=2025-11-15&to=2026-11-15");
      const ms = performance.now() - t;
      expect(res.status).toBe(200);
      return { ms, body: JSON.parse(res.text) as WebCost };
    };
    const cold = await timed();
    expect(cold.body.totals.turns).toBe(i);
    expect(cold.body.days).toHaveLength(366);
    // Then as in use: the current month grows by a row between requests (read
    // incrementally), the rest is served from the month cache.
    const warm: number[] = [];
    for (let n = 0; n < 5; n++) {
      appendFileSync(join(usage, "2026-11.ndjson"), JSON.stringify(row(end - 1000 - n, 1)) + "\n");
      const next = await timed();
      expect(next.body.totals.turns).toBe(i + n + 1);
      warm.push(next.ms);
    }
    const best = Math.min(...warm);
    console.log(`cost API, ${i} rows: cold ${cold.ms.toFixed(0)} ms, warm ${warm.map((ms) => ms.toFixed(0)).join("/")} ms`);
    // The budget: 200 ms per request with the month cache filled (the web
    // process fills it at start). Best of five, so a test worker competing for
    // the CPU with the rest of the suite does not decide it. The cold read of a
    // whole year (~150 ms on a laptop) gets a loose bound against regressions.
    expect(best).toBeLessThan(200);
    expect(cold.ms).toBeLessThan(2_000);
  });
});
