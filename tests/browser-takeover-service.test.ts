import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shownOrigin, shownUrl, siteOf, TAKEOVER_ACTIVE_BACKSTOP_MS, TAKEOVER_PENDING_MS, TAKEOVER_STOP_WAIT_MS, TakeoverService, type TabLookup, type TakeoverDeps, type TakeoverView } from "../src/browser-takeover/service.js";
import { TakeoverLog, takeoverLogPath } from "../src/browser-takeover/log.js";
import { egoCommandsRunning, egoLookup } from "../src/browser-takeover/ego.js";
import { takeoverHoldDenial } from "../src/browser-takeover/hold.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tomo-takeover-svc-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A service on a fake clock and timers, recording everything it tells the outside. */
function harness(overrides: Partial<TakeoverDeps> = {}) {
  let now = 1_000_000;
  const timers = new Map<number, { fn: () => void; at: number }>();
  let next = 1;
  const published: TakeoverView[][] = [];
  const rings: string[] = [];
  const delivered: Array<{ sessionKey: string; result: string; body: string }> = [];
  let lookup: TabLookup = { ok: true, url: "https://example.com/login?token=secret", targetId: "T1", spaceId: "7" };
  let running = 0;
  /** Whether the browser was already held when the running commands were counted. */
  const heldWhileCounting: boolean[] = [];
  const log = new TakeoverLog(takeoverLogPath(root));
  const service = new TakeoverService({
    lookup: async () => lookup,
    commandsRunning: async () => { heldWhileCounting.push(takeoverHoldDenial() !== null); return running; },
    surfaceReady: () => true,
    publish: (views) => { published.push(views); },
    ring: (record) => { rings.push(record.id); },
    deliver: (sessionKey, result, body) => { delivered.push({ sessionKey, result, body }); },
    log,
    now: () => now,
    setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
    ...overrides,
  });
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
  };
  const logLines = () => readFileSync(takeoverLogPath(root), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  return { service, published, rings, delivered, advance, log, logLines, setLookup: (l: TabLookup) => { lookup = l; }, setRunning: (n: number) => { running = n; }, heldWhileCounting, timers };
}

const ask = { sessionKey: "dm:owner", requester: { kind: "owner" } as const, space: "shop", tab: "p1", reason: "solve the CAPTCHA" };

describe("TakeoverService", () => {
  it("opens a pending request: card published with the host only, owner rung, logged", async () => {
    const h = harness();
    const result = await h.service.request(ask);
    expect(result).toMatchObject({ status: "pending", site: "example.com" });
    expect(h.published.at(-1)).toEqual([expect.objectContaining({ site: "example.com", reason: "solve the CAPTCHA", state: "pending" })]);
    expect(JSON.stringify(h.published)).not.toContain("secret");
    // The space's name is shown (the owner sees which space), its ids are not.
    expect(h.published.at(-1)?.[0]?.space).toBe("shop");
    expect(JSON.stringify(h.published)).not.toContain("T1");
    expect(h.rings).toHaveLength(1);
    expect(h.logLines()).toEqual([expect.objectContaining({ event: "requested", session: "dm:owner", site: "example.com" })]);
    expect(readFileSync(takeoverLogPath(root), "utf8")).not.toContain("secret");
  });

  it("only one at a time, across conversations", async () => {
    const h = harness();
    expect((await h.service.request(ask)).status).toBe("pending");
    const same = await h.service.request(ask);
    const other = await h.service.request({ ...ask, sessionKey: "task:s4", requester: { kind: "task", taskId: "s4" } });
    expect(same).toMatchObject({ status: "refused", reason: expect.stringContaining("You already have") });
    expect(other).toMatchObject({ status: "refused", reason: expect.stringContaining("only one can be open at a time") });
    expect(h.rings).toHaveLength(1);
  });

  it("only one at a time, even when a second request races the first's ego lookup", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ lookup: async () => { await gate; return { ok: true, url: "https://example.org/", targetId: "T1", spaceId: "7" }; } });
    const first = h.service.request(ask);
    const second = h.service.request({ ...ask, sessionKey: "task:s4", requester: { kind: "task", taskId: "s4" } });
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.status).sort()).toEqual(["pending", "refused"]);
    expect(h.service.views()).toHaveLength(1);
  });

  it("refuses without the web UI, or when ego cannot find the tab, and opens nothing", async () => {
    const h = harness({ surfaceReady: () => false });
    expect(await h.service.request(ask)).toMatchObject({ status: "refused", reason: expect.stringContaining("web UI is not running") });
    const g = harness();
    g.setLookup({ ok: false, reason: "No tab p1 in that space." });
    expect(await g.service.request(ask)).toEqual({ status: "refused", reason: "No tab p1 in that space." });
    expect(g.service.views()).toEqual([]);
    expect(g.rings).toEqual([]);
  });

  it("a request nobody accepts expires after 10 minutes and the asker is told", async () => {
    const h = harness();
    await h.service.request(ask);
    h.advance(TAKEOVER_PENDING_MS - 1);
    expect(h.delivered).toEqual([]);
    h.advance(1);
    expect(h.delivered).toEqual([{ sessionKey: "dm:owner", result: "expired", body: expect.stringContaining("Nobody took over the browser within 10 minutes") }]);
    expect(h.service.views()).toEqual([]);
    expect(h.published.at(-1)).toEqual([]);
    expect(h.logLines().at(-1)).toMatchObject({ event: "ended", result: "expired" });
  });

  it("accept: once, returns the target, re-arms to the backstop; a stale id is closed", async () => {
    const h = harness();
    const r = await h.service.request(ask);
    if (r.status !== "pending") throw new Error("not pending");
    expect(await h.service.accept("00000000-0000-4000-8000-000000000000")).toEqual({ ok: false, status: 404, code: "takeover_closed" });
    expect(takeoverHoldDenial()).toBeNull();
    expect(await h.service.accept(r.id)).toEqual({ ok: true, space: "shop", tab: "p1", spaceId: "7", targetId: "T1", origin: "https://example.com", site: "example.com" });
    // Live: every session's browser commands are refused until it ends.
    expect(takeoverHoldDenial()).toContain('task space "shop"');
    expect(await h.service.accept(r.id)).toEqual({ ok: false, status: 409, code: "takeover_active" });
    expect(h.published.at(-1)?.[0]?.state).toBe("active");
    h.advance(TAKEOVER_PENDING_MS + 1);
    expect(h.delivered).toEqual([]);
    // The backstop closes the card, so the web process stops the bridge; nothing is told, and nothing released, until it says the bridge is gone.
    h.advance(TAKEOVER_ACTIVE_BACKSTOP_MS);
    expect(h.published.at(-1)).toEqual([]);
    expect(h.delivered).toEqual([]);
    expect(takeoverHoldDenial()).not.toBeNull();
    expect((await h.service.request({ ...ask, sessionKey: "task:s4" })).status).toBe("refused");
    expect(h.service.finish(r.id, "stopped", "https://example.com/next?x=1", "p1")).toEqual({ ok: true });
    expect(h.delivered[0]).toMatchObject({ result: "expired", body: expect.stringContaining("ran out of time") });
    expect(h.delivered[0]!.body).toContain("The tab is now on https://example.com.");
    expect(takeoverHoldDenial()).toBeNull();
    expect(h.timers.size).toBe(0);
  });

  it("closed from this side with no word from the web process, it ends anyway after the stop wait", async () => {
    const h = harness();
    const r = await h.service.request(ask);
    if (r.status !== "pending") throw new Error("not pending");
    await h.service.accept(r.id);
    h.advance(TAKEOVER_ACTIVE_BACKSTOP_MS);
    h.advance(TAKEOVER_STOP_WAIT_MS - 1);
    expect(h.delivered).toEqual([]);
    expect(takeoverHoldDenial()).not.toBeNull();
    h.advance(1);
    expect(h.delivered).toEqual([expect.objectContaining({ result: "expired" })]);
    expect(takeoverHoldDenial()).toBeNull();
  });

  it("does not start while other browser commands run, unless the owner starts anyway; the browser is held while they are counted", async () => {
    const h = harness();
    const r = await h.service.request(ask);
    if (r.status !== "pending") throw new Error("not pending");
    h.setRunning(2);
    expect(await h.service.accept(r.id)).toEqual({ ok: false, status: 409, code: "takeover_browser_busy" });
    // No command could start between the count and the answer; refused, the browser is let go and the card still waits.
    expect(h.heldWhileCounting).toEqual([true]);
    expect(takeoverHoldDenial()).toBeNull();
    expect(h.service.views()).toEqual([expect.objectContaining({ state: "pending" })]);
    expect(await h.service.accept(r.id, true)).toMatchObject({ ok: true });
    expect(h.heldWhileCounting).toEqual([true]);
    expect(takeoverHoldDenial()).not.toBeNull();
    expect(h.logLines().at(-1)).toMatchObject({ event: "accepted", note: "forced" });
  });

  it("finish delivers the result with the current URL to the asking session, once", async () => {
    const h = harness();
    const r = await h.service.request({ ...ask, sessionKey: "task:s9", requester: { kind: "task", taskId: "s9" } });
    if (r.status !== "pending") throw new Error("not pending");
    await h.service.accept(r.id);
    h.advance(30_000);
    expect(h.service.finish(r.id, "done", "https://example.com/account/cb?code=one-time#frag", "p3")).toEqual({ ok: true });
    // The origin only: neither a sign-in callback's code nor its path reaches the transcript.
    expect(h.delivered).toEqual([{ sessionKey: "task:s9", result: "done", body: expect.stringContaining("The tab is now on https://example.com.") }]);
    expect(h.delivered[0]!.body).not.toContain("one-time");
    expect(h.delivered[0]!.body).not.toContain("/account");
    expect(h.delivered[0]!.body).toContain("ended on tab p3");
    expect(h.delivered[0]!.body).toContain('useTaskSpace("shop")');
    expect(h.service.finish(r.id, "failed")).toEqual({ ok: false, status: 404, code: "takeover_closed" });
    expect(h.delivered).toHaveLength(1);
    expect(h.logLines().at(-1)).toMatchObject({ event: "ended", result: "done", heldMs: 30_000 });
    expect(h.timers.size).toBe(0);
  });

  it("declined before accepting, and unreachable, are told as failed", async () => {
    const h = harness();
    const r = await h.service.request(ask);
    if (r.status !== "pending") throw new Error("not pending");
    h.service.finish(r.id, "failed");
    expect(h.delivered[0]).toMatchObject({ result: "failed", body: expect.stringContaining("declined") });
    const again = await h.service.request(ask);
    if (again.status !== "pending") throw new Error("not pending");
    await h.service.accept(again.id);
    h.service.finish(again.id, "unreachable");
    expect(h.delivered[1]).toMatchObject({ result: "failed", body: expect.stringContaining("could not start") });
    const third = await h.service.request(ask);
    if (third.status !== "pending") throw new Error("not pending");
    await h.service.accept(third.id);
    h.service.finish(third.id, "changed");
    expect(h.delivered[2]).toMatchObject({ result: "failed", body: expect.stringContaining("no longer the tab you asked about") });
  });

  it("a takeover a restart cut is told as expired at the next start, once", async () => {
    const h = harness();
    await h.service.request(ask);
    h.service.shutdown();
    const next = harness();
    next.service.recoverAtStartup();
    expect(next.delivered).toEqual([{ sessionKey: "dm:owner", result: "expired", body: expect.stringContaining("Tomo restarted") }]);
    const after = harness();
    after.service.recoverAtStartup();
    expect(after.delivered).toEqual([]);
  });
});

describe("TakeoverLog", () => {
  it("is private, and an unreadable line does not stop the rest", () => {
    const log = new TakeoverLog(takeoverLogPath(root));
    log.write({ event: "requested", id: "a", session: "dm:owner", site: "example.com", at: 1 });
    expect(statSync(takeoverLogPath(root)).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "data")).mode & 0o777).toBe(0o700);
    writeFileSync(takeoverLogPath(root), `${readFileSync(takeoverLogPath(root), "utf8")}{not json\n`);
    expect(log.unfinished()).toEqual([{ id: "a", session: "dm:owner" }]);
  });

  it("trim keeps the last 1000 lines", () => {
    const log = new TakeoverLog(takeoverLogPath(root));
    for (let i = 0; i < 1_005; i++) log.write({ event: "accepted", id: String(i), at: i });
    log.trim();
    const lines = readFileSync(takeoverLogPath(root), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1_000);
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: "5" });
  });
});

describe("shownUrl", () => {
  it("keeps origin and path, never the query or fragment", () => {
    expect(shownUrl("https://accounts.example.com/oauth/cb?code=abc&state=x#t=1")).toBe("https://accounts.example.com/oauth/cb");
    expect(shownUrl("about:blank")).toBe("about:blank");
    expect(shownUrl("nonsense")).toBe("");
  });
});

describe("shownOrigin", () => {
  it("keeps the origin only", () => {
    expect(shownOrigin("https://accounts.example.com:8443/oauth/cb?code=abc#t")).toBe("https://accounts.example.com:8443");
    expect(shownOrigin("about:blank")).toBe("about:");
    expect(shownOrigin("nonsense")).toBe("");
  });
});

describe("egoCommandsRunning", () => {
  it("counts the ego-browser processes in the process table, and 0 when it cannot be read", async () => {
    const ps = join(root, "ps");
    writeFileSync(ps, "#!/bin/sh\nprintf '/sbin/launchd\\n/Users/x/.local/bin/ego-browser\\n/opt/ego-browser-helper\\nego-browser\\n'\n", { mode: 0o755 });
    expect(await egoCommandsRunning({ ps })).toBe(2);
    expect(await egoCommandsRunning({ ps: join(root, "missing") })).toBe(0);
  });
});

describe("siteOf", () => {
  it("keeps the host only", () => {
    expect(siteOf("https://accounts.example.com:8443/signin?code=1#x")).toBe("accounts.example.com:8443");
    expect(siteOf("about:blank")).toBe("about");
    expect(siteOf("not a url")).toBe("");
  });
});

describe("egoLookup", () => {
  const fakeEgo = (line: string, stream: "out" | "err") => {
    const path = join(root, "ego-browser");
    writeFileSync(path, `#!/bin/sh\ncat >/dev/null\necho '${line}'${stream === "err" ? " >&2" : ""}\n`, { mode: 0o755 });
    return () => path;
  };

  it("reads the marker line whichever stream ego prints it on", async () => {
    for (const stream of ["err", "out"] as const) {
      const lookup = egoLookup({ binary: fakeEgo('TAKEOVER_LOOKUP {"url":"http://example.test/a","targetId":"T1","spaceId":"7"}', stream) });
      expect(await lookup("shop", "p1"), stream).toEqual({ ok: true, url: "http://example.test/a", targetId: "T1", spaceId: "7" });
    }
  });

  it("tells the agent why a space or tab cannot be used", async () => {
    expect(await egoLookup({ binary: fakeEgo('TAKEOVER_LOOKUP {"error":"not_agent","ownership":"user"}', "err") })("shop", "p1"))
      .toMatchObject({ ok: false, reason: expect.stringContaining("not under your control (ownership: user)") });
    expect(await egoLookup({ binary: fakeEgo('TAKEOVER_LOOKUP {"error":"no_tab","tabs":["p2"]}', "err") })("shop", "p1"))
      .toMatchObject({ ok: false, reason: expect.stringContaining("has no tab p1 (its tabs: p2)") });
    expect(await egoLookup({ binary: fakeEgo('TAKEOVER_LOOKUP {"error":"ambiguous"}', "err") })("shop", "p1"))
      .toMatchObject({ ok: false, reason: expect.stringContaining("More than one task space") });
    // A tab without an identity is not one the bridge could check later.
    expect(await egoLookup({ binary: fakeEgo('TAKEOVER_LOOKUP {"url":"http://example.test/a"}', "err") })("shop", "p1")).toMatchObject({ ok: false });
    expect(await egoLookup({ binary: () => undefined })("shop", "p1")).toMatchObject({ ok: false, reason: expect.stringContaining("not installed") });
  });
});
