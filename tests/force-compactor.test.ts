import { beforeEach, describe, expect, it, vi } from "vitest";

const { cfg } = vi.hoisted(() => ({ cfg: { lcm: { forceCompactAtPct: 95 }, locale: undefined as string | undefined } }));
vi.mock("../src/config.js", () => ({ config: cfg }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { ForceCompactor, FORCE_COMPACT_MAX_PER_HOUR, FORCE_COMPACT_FAILED_BLOCKS, MAX_UNCLEAR_TRIES, SUMMARY_WAIT_MS, sessionNote, memoryPassNote, heldDroppedNotice } = await import("../src/agent/force-compactor.js");
const { ContextBlock } = await import("../src/agent/context-block.js");
import type { ContextBlockDeps } from "../src/agent/context-block.js";
import type { ForceCompactorDeps } from "../src/agent/force-compactor.js";
import type { ForceCompactReport } from "../src/lcm/force-compact.js";
import type { RunningTaskRecord } from "../src/agent/running-agents-ledger.js";

const reading = (used: number, max = 1000, estimated = false, inputTokens = 500) => ({
  costUsd: 0, inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
  contextUsed: used, contextMax: max, ...(estimated ? { contextEstimated: true } : {}),
});

const okReport = (over: Partial<ForceCompactReport> = {}): ForceCompactReport => ({
  beforeTokens: 960, afterTokens: 400, contextMax: 1000, pruned: { entries: 3, chars: 9000 },
  summarized: [{ from: "2026-11-22 09:00", to: "2026-11-22 18:00", events: 40, blockTag: "daily 2026-11-22" }],
  archived: [], usageCapped: 1, usageCurrent: true, reachedSafe: true, ok: true, errors: [], ...over,
});

const agent: RunningTaskRecord = { sessionKey: "telegram:-100", taskId: "a1", kind: "agent", taskType: "local_agent", subagentType: "general-purpose", description: "research", startedAt: 1, lastActivityAt: 2 };

/** `notifyOwner` and `queueNote` stay the mocks: the tests read their calls. */
function makeDeps(over: Partial<Omit<ForceCompactorDeps, "notifyOwner" | "queueNote">> = {}) {
  const events: string[] = [];
  const release = vi.fn(() => { events.push("release"); });
  const deps = {
    hold: vi.fn((key: string) => { events.push("hold"); return { key, release }; }),
    quiesce: vi.fn(async (_h: unknown, beforeClose: () => boolean) => { events.push("quiesce"); return beforeClose() ? "sdk-1" : null; }),
    markInterrupted: vi.fn(() => { events.push("mark"); return [agent]; }),
    sessionClosed: vi.fn(),
    sdkSessionId: vi.fn<ForceCompactorDeps["sdkSessionId"]>(() => "sdk-1"),
    compact: vi.fn(async () => { events.push("compact"); return okReport(); }),
    queueNote: vi.fn((_k: string, _n: string) => { events.push("note"); return true; }),
    notifyOwner: vi.fn<ForceCompactorDeps["notifyOwner"]>(async () => { events.push("owner"); return true; }),
    groupTitle: vi.fn(() => "Family"),
    spaceName: vi.fn(() => "the space “Rewrite”"),
    reportInterrupted: vi.fn(() => { events.push("interrupted-note"); }),
    ...over,
  };
  return { deps, events, release };
}

beforeEach(() => { cfg.lcm.forceCompactAtPct = 95; });

describe("ForceCompactor triggers", () => {
  it("starts at the threshold, not below it, and never on an estimated reading", async () => {
    const { deps } = makeDeps();
    const fc = new ForceCompactor(deps);
    expect(fc.maybeStart("dm:owner", reading(949), "threshold")).toBe(false);
    expect(fc.maybeStart("dm:owner", reading(990, 1000, true), "threshold")).toBe(false);
    expect(deps.hold).not.toHaveBeenCalled();
    expect(fc.maybeStart("dm:owner", reading(950), "threshold")).toBe(true);
    await fc.running("dm:owner");
    expect(deps.compact).toHaveBeenCalledWith(expect.objectContaining({ key: "dm:owner", sdkSessionId: "sdk-1", contextUsed: 950, contextMax: 1000 }));
  });

  it("starts on \"Prompt is too long\" at any reading, with the window seen earlier", async () => {
    const { deps } = makeDeps();
    const fc = new ForceCompactor(deps);
    fc.maybeStart("dm:owner", reading(100, 200_000), "threshold");
    expect(fc.maybeStart("dm:owner", null, "prompt-too-long")).toBe(true);
    await fc.running("dm:owner");
    expect(deps.compact).toHaveBeenCalledWith(expect.objectContaining({ contextMax: 200_000 }));
  });

  it("does not calibrate on a reading from a turn the CLI refused locally (no tokens: the stale anchor itself)", async () => {
    const { deps } = makeDeps();
    const fc = new ForceCompactor(deps);
    expect(fc.maybeStart("dm:owner", reading(995, 1000, false, 0), "threshold")).toBe(true);
    await fc.running("dm:owner");
    expect(deps.compact).toHaveBeenCalledWith(expect.objectContaining({ key: "dm:owner", sdkSessionId: "sdk-1", contextUsed: undefined, contextMax: 1000 }));
  });

  it.each([0, 100])("is off at forceCompactAtPct=%s, for both triggers", (pct) => {
    cfg.lcm.forceCompactAtPct = pct;
    const { deps } = makeDeps();
    const fc = new ForceCompactor(deps);
    expect(fc.maybeStart("dm:owner", reading(999), "threshold")).toBe(false);
    expect(fc.maybeStart("dm:owner", reading(999), "prompt-too-long")).toBe(false);
    expect(deps.hold).not.toHaveBeenCalled();
  });

  it("runs one compaction per key at a time, and none when the hold is refused", async () => {
    let finish!: () => void;
    const { deps } = makeDeps({ compact: vi.fn(() => new Promise<ForceCompactReport>((r) => { finish = () => r(okReport()); })) });
    const fc = new ForceCompactor(deps);
    expect(fc.maybeStart("dm:owner", reading(990), "threshold")).toBe(true);
    expect(fc.maybeStart("dm:owner", reading(990), "prompt-too-long")).toBe(true);
    expect(deps.hold).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(deps.compact).toHaveBeenCalled());
    finish();
    await fc.running("dm:owner");

    const refused = makeDeps({ hold: vi.fn(() => null) });
    const fc2 = new ForceCompactor(refused.deps);
    expect(fc2.maybeStart("dm:owner", reading(990), "threshold")).toBe(false);
    expect(refused.deps.quiesce).not.toHaveBeenCalled();
  });

  it(`gives up after ${FORCE_COMPACT_MAX_PER_HOUR} runs in an hour and tells the owner once`, async () => {
    let now = 0;
    const { deps } = makeDeps({ now: () => now });
    const fc = new ForceCompactor(deps);
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) {
      expect(fc.maybeStart("dm:owner", reading(990), "threshold")).toBe(true);
      await fc.running("dm:owner");
      now += 60_000;
    }
    deps.notifyOwner.mockClear();
    expect(fc.maybeStart("dm:owner", reading(990), "threshold")).toBe(false);
    expect(fc.maybeStart("dm:owner", reading(990), "threshold")).toBe(false);
    expect(deps.notifyOwner.mock.calls.filter((c) => /3 times/.test(String(c[0])))).toHaveLength(1);
    now += 61 * 60_000;
    expect(fc.maybeStart("dm:owner", reading(990), "threshold")).toBe(true);
  });
});

describe("ForceCompactor run", () => {
  it("names a space as this space in its own feed and by its name in the owner's chat, and offers no command a space cannot run", async () => {
    const SPACE = "space:c1";
    const told = (deps: { notifyOwner: { mock: { calls: unknown[][] } } }) => deps.notifyOwner.mock.calls.map(([text, about]) => [String(text).split(" ").slice(0, 6).join(" "), about]);
    let now = 0;
    const done = makeDeps({ now: () => now });
    const fc = new ForceCompactor(done.deps);
    fc.maybeStart(SPACE, reading(970), "threshold");
    await fc.running(SPACE);
    fc.maybeStart(SPACE, reading(300), "threshold");
    // Run until it gives up: compacted, told, and then the hourly limit.
    for (let i = 1; i < FORCE_COMPACT_MAX_PER_HOUR; i++) { now += 60_000; fc.maybeStart(SPACE, reading(990), "threshold"); await fc.running(SPACE); }
    fc.maybeStart(SPACE, reading(990), "threshold");
    const runs = done.deps.notifyOwner.mock.calls;
    expect(runs.map(([, about]) => about)).toEqual(runs.map(() => SPACE));
    expect(String(runs[0]![0])).toMatch(/^🗜️ The context of this space was full \(97%\)/);
    expect(String(runs.at(-1)![0])).toMatch(/^⚠️ The context of this space keeps filling up/);

    const failed = makeDeps({ compact: vi.fn(async () => { throw new Error("disk full"); }) });
    const fc2 = new ForceCompactor(failed.deps);
    fc2.maybeStart(SPACE, reading(990), "threshold");
    await fc2.running(SPACE);
    const waiting = makeDeps({ compact: vi.fn(async () => okReport({ ok: false, pruned: null, summarized: [], usageCapped: 1, reachedSafe: false, afterTokens: 900, errors: ["summary temporarily unavailable"], summaryUnavailable: { reason: "limit", unclear: false } })) });
    const fc3 = new ForceCompactor(waiting.deps);
    fc3.maybeStart(SPACE, reading(990), "threshold");
    await fc3.running(SPACE);
    expect([...told(failed.deps), ...told(waiting.deps)]).toEqual([["⚠️ The context of this space", SPACE], ["⚠️ The context of this space", SPACE]]);
    expect(String(waiting.deps.notifyOwner.mock.calls[0]![0])).toMatch(/summary model is unavailable/);
    const over = makeDeps();
    const fc4 = new ForceCompactor(over.deps);
    fc4.maybeStart(SPACE, reading(990), "threshold");
    await fc4.running(SPACE);
    fc4.maybeStart(SPACE, reading(990, 1000, false, 0), "prompt-too-long");
    await vi.waitFor(() => expect(over.deps.notifyOwner).toHaveBeenCalledTimes(1));
    expect(String(over.deps.notifyOwner.mock.calls[0]![0])).toMatch(/^⚠️ Tomo force-compacted this space .*still refused/);

    // Each comes worded for the owner's chat too, naming the space, should its
    // feed not take it; neither offers what a space has no way to do.
    const calls = [done, failed, waiting, over].flatMap((d) => d.deps.notifyOwner.mock.calls);
    for (const [text, , elsewhere] of calls) {
      expect(String(elsewhere)).toBe(String(text).replace("this space", "the space “Rewrite”"));
      for (const words of [String(text), String(elsewhere)]) {
        expect(words).not.toMatch(/\/new|\/rewind|on that session|prune-tools/);
      }
    }
    expect(done.deps.spaceName).toHaveBeenCalledWith(SPACE);
  });

  it("records the background work, then closes, compacts, notes the session inside the hold, and tells the owner once", async () => {
    const { deps, events } = makeDeps();
    const fc = new ForceCompactor(deps);
    fc.maybeStart("telegram:-100", reading(970), "threshold");
    await fc.running("telegram:-100");
    expect(events).toEqual(["hold", "quiesce", "mark", "compact", "note", "interrupted-note", "release"]);
    // The result is told only once the next turn shows it reached the API.
    fc.maybeStart("telegram:-100", reading(300), "threshold");
    expect(events.at(-1)).toBe("owner");
    expect(deps.reportInterrupted).toHaveBeenCalledWith("telegram:-100", [agent]);
    const note = deps.queueNote.mock.calls[0][1];
    expect(note).toContain('<tomo-event type="force-compacted"');
    expect(note).toContain("summarized 2026-11-22 09:00 → 2026-11-22 18:00");
    expect(note).toContain("1 background task(s)");
    // A group: its title, never its content, in the owner's DM.
    const owner = String(deps.notifyOwner.mock.calls[0][0]);
    expect(owner).toContain("“Family”");
    expect(owner).toContain("97%");
    expect(owner).toContain("40%");
    expect(owner).not.toContain("2026-11-22");
    expect(owner).toMatch(/1 background task was stopped/);
  });

  it("aborts without closing or compacting when the interrupted work cannot be recorded", async () => {
    const { deps, release } = makeDeps({ markInterrupted: vi.fn(() => null) });
    const fc = new ForceCompactor(deps);
    fc.maybeStart("dm:owner", reading(990), "threshold");
    await fc.running("dm:owner");
    expect(deps.compact).not.toHaveBeenCalled();
    expect(deps.queueNote).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
    expect(String(deps.notifyOwner.mock.calls[0][0])).toMatch(/could not compact/);
  });

  it("releases the hold and reports a failure when the compaction throws", async () => {
    const { deps, release } = makeDeps({ compact: vi.fn(async () => { throw new Error("disk full"); }) });
    const fc = new ForceCompactor(deps);
    fc.maybeStart("dm:owner", reading(990), "threshold");
    await fc.running("dm:owner");
    expect(release).toHaveBeenCalledTimes(1);
    expect(String(deps.notifyOwner.mock.calls[0][0])).toMatch(/could not compact/);
    expect(fc.running("dm:owner")).toBeUndefined();
  });

  it("reports a run that did not complete as a failure — and what it did change, if anything", async () => {
    const none = makeDeps({ compact: vi.fn(async () => okReport({ ok: false, pruned: null, summarized: [], usageCapped: 0, errors: ["archive rewrite: refused"] })) });
    const fc = new ForceCompactor(none.deps);
    fc.maybeStart("dm:owner", reading(990), "threshold");
    await fc.running("dm:owner");
    expect(none.deps.queueNote).not.toHaveBeenCalled();
    expect(String(none.deps.notifyOwner.mock.calls[0][0])).toMatch(/could not compact it itself.*Nothing was changed/);

    const part = makeDeps({ compact: vi.fn(async () => okReport({ ok: false, usageCapped: 0, errors: ["archive rewrite: refused"] })) });
    const fc2 = new ForceCompactor(part.deps);
    fc2.maybeStart("dm:owner", reading(990), "threshold");
    await fc2.running("dm:owner");
    expect(part.deps.queueNote.mock.calls[0][1]).toContain("could not finish");
    expect(String(part.deps.notifyOwner.mock.calls[0][0])).toMatch(/compacted part of it.*could not finish/);
  });

  it("words the owner's notice from the report: still high, and nothing archived or stopped; or all three parts", async () => {
    const notice = async (over: Partial<ForceCompactReport>, interrupted: RunningTaskRecord[]) => {
      const { deps } = makeDeps({ compact: vi.fn(async () => okReport(over)), markInterrupted: vi.fn(() => interrupted) });
      const fc = new ForceCompactor(deps);
      fc.maybeStart("dm:owner", reading(970), "threshold");
      await fc.running("dm:owner");
      fc.maybeStart("dm:owner", reading(300), "threshold");
      return String(deps.notifyOwner.mock.calls[0][0]);
    };
    expect(await notice({ reachedSafe: false, afterTokens: 900 }, [])).toBe(
      "🗜️ The context of your conversation was full (97%). Tomo compacted it itself, but it is still about 90%; the next turn may need another pass.");
    expect(await notice({ archived: [{ from: "a", to: "b", events: 5, blockTag: "daily x" }] }, [agent, { ...agent, taskId: "a2" }])).toBe(
      "🗜️ The context of your conversation was full (97%), so Tomo compacted it itself — now about 40%. Part of the history could not be summarized and was archived instead (still searchable). 2 background tasks were stopped for it and will be resumed.");
  });

  it("recovers a refusal right after a restart with the window the registry recorded", async () => {
    const { deps } = makeDeps({ persistedWindow: () => 1_000_000 });
    const fc = new ForceCompactor(deps);
    expect(fc.maybeStart("dm:owner", null, "prompt-too-long")).toBe(true);
    await fc.running("dm:owner");
    expect(deps.compact).toHaveBeenCalledWith(expect.objectContaining({ contextMax: 1_000_000 }));
    const none = makeDeps();
    expect(new ForceCompactor(none.deps).maybeStart("dm:owner", null, "prompt-too-long")).toBe(false);
  });

  it("stop() aborts a running compaction, waits for it, and starts no new one", async () => {
    let seen: AbortSignal | undefined;
    const { deps } = makeDeps({
      compact: vi.fn(({ signal }) => { seen = signal; return new Promise<ForceCompactReport>((r) => signal.addEventListener("abort", () => r(okReport({ ok: false, errors: ["aborted (shutdown)"] })))); }),
    });
    const fc = new ForceCompactor(deps);
    fc.maybeStart("dm:owner", reading(990), "threshold");
    await vi.waitFor(() => expect(deps.compact).toHaveBeenCalled());
    await fc.stop();
    expect(seen?.aborted).toBe(true);
    expect(fc.running("dm:owner")).toBeUndefined();
    expect(fc.maybeStart("telegram:-1", reading(990), "threshold")).toBe(false);
  });

  it("judges the result by the next turn: recovered when it reached the API, still-over when refused again", async () => {
    const { log } = await import("../src/logger.js");
    const a = makeDeps();
    const fc = new ForceCompactor(a.deps);
    fc.maybeStart("dm:owner", reading(990), "threshold");
    await fc.running("dm:owner");
    expect(a.deps.notifyOwner).not.toHaveBeenCalled();
    // A locally refused turn: no tokens, then the prompt-too-long call.
    // Another kind of failed turn judges nothing.
    fc.maybeStart("dm:owner", reading(300), "turn-failed");
    expect(a.deps.notifyOwner).not.toHaveBeenCalled();
    fc.maybeStart("dm:owner", reading(990, 1000, false, 0), "prompt-too-long");
    await vi.waitFor(() => expect(a.deps.notifyOwner).toHaveBeenCalledTimes(1));
    expect(String(a.deps.notifyOwner.mock.calls[0][0])).toMatch(/still refused/);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ result: "still-over" }), "Forced compaction result");

    const b = makeDeps();
    const fc2 = new ForceCompactor(b.deps);
    fc2.maybeStart("dm:owner", reading(990), "threshold");
    await fc2.running("dm:owner");
    fc2.maybeStart("dm:owner", reading(300), "threshold");
    expect(String(b.deps.notifyOwner.mock.calls[0][0])).toMatch(/now about 40%/);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ result: "recovered" }), "Forced compaction result");
    fc2.maybeStart("dm:owner", reading(300), "threshold");
    expect(b.deps.notifyOwner).toHaveBeenCalledTimes(1);
  });

  it("keeps the ledger cut-off until a CLI that outlived the close has exited", async () => {
    let exit!: () => void;
    const untilExit = new Promise<void>((r) => { exit = r; });
    const { deps } = makeDeps({ quiesce: vi.fn(async (h: { untilExit?: Promise<void> }, beforeClose: () => boolean) => { beforeClose(); h.untilExit = untilExit; return null; }) as never });
    const fc = new ForceCompactor(deps);
    fc.maybeStart("dm:owner", reading(990), "threshold");
    await fc.running("dm:owner");
    expect(deps.sessionClosed).not.toHaveBeenCalled();
    exit();
    await vi.waitFor(() => expect(deps.sessionClosed).toHaveBeenCalledWith("dm:owner"));
  });

  it("asks the owner's DM, and only it, for the memory pass of the days it took, held for the owner's own turn", async () => {
    const dm = makeDeps();
    const fc = new ForceCompactor(dm.deps);
    fc.maybeStart("dm:owner", reading(970), "threshold");
    await fc.running("dm:owner");
    expect(dm.events).toEqual(["hold", "quiesce", "mark", "compact", "note", "note", "interrupted-note", "release"]);
    const pass = dm.deps.queueNote.mock.calls[1][1];
    expect(pass).toMatch(/^<tomo-event type="force-compacted" name="memory-pass"[^>]* audience="owner">/);
    expect(pass).toContain("2026-11-22 09:00 → 2026-11-22 18:00");
    expect(pass).toContain("recall_conversation");

    const group = makeDeps();
    const fg = new ForceCompactor(group.deps);
    fg.maybeStart("telegram:-100", reading(970), "threshold");
    await fg.running("telegram:-100");
    expect(group.deps.queueNote).toHaveBeenCalledTimes(1);

    const pruned = makeDeps({ compact: vi.fn(async () => okReport({ summarized: [] })) });
    const fp = new ForceCompactor(pruned.deps);
    fp.maybeStart("dm:owner", reading(970), "threshold");
    await fp.running("dm:owner");
    expect(pruned.deps.queueNote).toHaveBeenCalledTimes(1);
    expect(memoryPassNote(okReport({ summarized: [], archived: [{ from: "a", to: "b", events: 5 }] }))).toContain("took a → b out");
  });

  it("tells the session about an archive fallback and a still-high result", () => {
    const note = sessionNote({ reason: "prompt-too-long", beforePct: 99 }, okReport({
      summarized: [], archived: [{ from: "a", to: "b", events: 5, blockTag: "daily x" }], afterTokens: 800, reachedSafe: false,
    }), []);
    expect(note).toContain("Prompt is too long");
    expect(note).toContain("archived a → b (5 events) without a summary");
    expect(note).toContain("still high");
  });
});

describe("a refusal after a forced compaction (provenOver)", () => {
  const refused = reading(1060, 1000, false, 0);
  /** One reason per turn; what each run it started was told. */
  async function turns(steps: Array<"refused" | "answered" | "failed" | "full" | ((fc: InstanceType<typeof ForceCompactor>) => void)>, over: Parameters<typeof makeDeps>[0] = {}) {
    const compact = vi.fn<ForceCompactorDeps["compact"]>(over.compact ?? (async () => okReport()));
    const { deps } = makeDeps({ ...over, compact });
    const fc = new ForceCompactor(deps);
    for (const step of steps) {
      if (typeof step === "function") step(fc);
      else if (step === "refused") fc.maybeStart("dm:owner", refused, "prompt-too-long");
      else if (step === "failed") fc.maybeStart("dm:owner", refused, "turn-failed");
      else fc.maybeStart("dm:owner", reading(step === "full" ? 990 : 300), "threshold");
      await fc.running("dm:owner");
    }
    return compact.mock.calls.map(([a]) => a.provenOver);
  }

  it("is told to the next run, never to the first: that refusal may be the CLI's own, on a stale reading", async () => {
    expect(await turns(["refused", "refused", "refused"])).toEqual([false, true, true]);
    expect(await turns(["refused", "failed", "refused"])).toEqual([false, true]);
  });

  it("counts after a run that found nothing to do, and after a later one that could not finish", async () => {
    const nothing = okReport({ ok: false, pruned: null, summarized: [], usageCapped: 0, errors: ["nothing done"] });
    expect(await turns(["refused", "refused"], { compact: async () => nothing })).toEqual([false, true]);
    const reports = [okReport(), okReport({ ok: false, usageCurrent: false, errors: ["archive rewrite: refused"] }), okReport()];
    expect(await turns(["refused", "refused", "refused"], { compact: async () => reports.shift()! })).toEqual([false, true, true]);
  });

  it("does not count when that run left the old usage readings in place: the CLI may still refuse on them", async () => {
    const stopped = okReport({ ok: false, usageCurrent: false, errors: ["archive rewrite: refused"] });
    expect(await turns(["refused", "refused"], { compact: async () => stopped })).toEqual([false, false]);
  });

  it("is over once a turn gets through, someone else compacts, or the key has a new conversation", async () => {
    expect(await turns(["refused", "answered", "refused"])).toEqual([false, false]);
    expect(await turns(["refused", (fc) => fc.fileChanged("dm:owner"), "refused"])).toEqual([false, false]);
    expect(await turns(["refused", (fc) => fc.startedOver("dm:owner"), "refused"])).toEqual([false, false]);
    const ids = ["sdk-1", "sdk-2", "sdk-2"];
    const quiesce = vi.fn(async (_h: unknown, beforeClose: () => boolean) => { beforeClose(); return ids.shift()!; });
    expect(await turns(["refused", "refused", "refused"], { quiesce })).toEqual([false, false, true]);
  });

  it("is not claimed for a run the threshold started: its reading is real", async () => {
    expect(await turns(["full", "full"])).toEqual([false, false]);
    expect(await turns(["refused", (fc) => fc.maybeStart("dm:owner", reading(990, 1000, false, 0), "threshold")])).toEqual([false, false]);
  });
});

describe("no summary to be had for now", () => {
  const START = new Date(2026, 10, 23, 15, 0).getTime();
  const unavailable = (over: Partial<NonNullable<ForceCompactReport["summaryUnavailable"]>> = {}, report: Partial<ForceCompactReport> = {}) => okReport({
    ok: false, pruned: null, summarized: [], usageCapped: 0, reachedSafe: false, afterTokens: 900, errors: ["summary temporarily unavailable"],
    summaryUnavailable: { reason: "limit", unclear: false, ...over }, ...report,
  });
  function start(report: () => ForceCompactReport) {
    const clock = { now: START };
    const compact = vi.fn<ForceCompactorDeps["compact"]>(async () => report());
    const { deps } = makeDeps({ compact, now: () => clock.now });
    const fc = new ForceCompactor(deps);
    const refuse = async (key = "dm:owner") => {
      const started = fc.maybeStart(key, reading(1060, 1000, false, 0), "prompt-too-long");
      await fc.running(key);
      return started;
    };
    return { clock, compact, deps, fc, refuse };
  }

  it("turns meanwhile start no run: nothing closed, stopped or told again", async () => {
    const t = start(() => unavailable());
    expect(await t.refuse()).toBe(true);
    for (let i = 0; i < 10; i++) {
      t.clock.now += 60_000;
      expect(await t.refuse()).toBe(false);
      expect(t.fc.maybeStart("dm:owner", reading(990), "threshold")).toBe(false);
    }
    for (const step of [t.deps.hold, t.deps.quiesce, t.deps.markInterrupted, t.deps.compact, t.deps.notifyOwner]) expect(step).toHaveBeenCalledTimes(1);
    expect(String(t.deps.notifyOwner.mock.calls[0][0])).toMatch(/summary model is unavailable.*tries again after/);
  });

  it("does not count toward the hourly limit, and tells the owner once however many tries it takes", async () => {
    const t = start(() => unavailable({ resetsAt: t.clock.now + 60_000 }));
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR + 3; i++) {
      expect(await t.refuse()).toBe(true);
      t.clock.now += 3 * 60_000;
    }
    expect(t.deps.notifyOwner).toHaveBeenCalledTimes(1);
    t.compact.mockImplementation(async () => okReport());
    expect(await t.refuse()).toBe(true);
    t.fc.maybeStart("dm:owner", reading(300), "threshold");
    expect(String(t.deps.notifyOwner.mock.calls.at(-1)![0])).toMatch(/now about 40%/);
  });

  it("waits for the reset when it is known, else a fixed while", async () => {
    const hours = 3 * 60 * 60_000;
    const known = start(() => unavailable({ resetsAt: START + hours }));
    await known.refuse();
    known.clock.now = START + hours;
    expect(await known.refuse()).toBe(false);
    known.clock.now = START + hours + 60_000;
    expect(await known.refuse()).toBe(true);

    // Past, or further off than any usage window: not believed.
    for (const resetsAt of [undefined, START - 1, START + 30 * 24 * hours]) {
      const t = start(() => unavailable(resetsAt === undefined ? {} : { resetsAt }));
      await t.refuse();
      t.clock.now = START + SUMMARY_WAIT_MS - 1;
      expect(await t.refuse()).toBe(false);
      t.clock.now = START + SUMMARY_WAIT_MS;
      expect(await t.refuse()).toBe(true);
    }
  });

  it("the run after the wait is still told the estimate was too low", async () => {
    const reports = [okReport(), unavailable({}, { usageCurrent: true }), unavailable({}, { usageCurrent: false }), okReport()];
    const t = start(() => reports.shift()!);
    await t.refuse();
    for (let i = 0; i < 3; i++) { await t.refuse(); t.clock.now += SUMMARY_WAIT_MS; }
    expect(t.compact.mock.calls.map(([a]) => a.provenOver)).toEqual([false, true, true, true]);
  });

  it("waits on the SDK session the run compacted while the registry has none stored for the key", async () => {
    const clock = { now: START };
    const compact = vi.fn<ForceCompactorDeps["compact"]>(async () => unavailable());
    const { deps } = makeDeps({ compact, now: () => clock.now, sdkSessionId: () => undefined });
    const fc = new ForceCompactor(deps);
    const refuse = async () => { const started = fc.maybeStart("dm:owner", reading(1060, 1000, false, 0), "prompt-too-long"); await fc.running("dm:owner"); return started; };
    expect(await refuse()).toBe(true);
    for (let i = 0; i < 5; i++) expect(await refuse()).toBe(false);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(fc.blocked("dm:owner")).toEqual({ reason: "waiting-for-summary", until: START + SUMMARY_WAIT_MS });
  });

  it("lets a stretch be archived only after tries in a row failed on it for no known reason", async () => {
    const after = async (reports: ForceCompactReport[]) => {
      const t = start(() => reports.shift()!);
      while (reports.length > 0) { await t.refuse(); t.clock.now += SUMMARY_WAIT_MS; }
      return t.compact.mock.calls.map(([a]) => a.archiveUnclear);
    };
    const unclear = () => unavailable({ unclear: true });
    const tries = Array.from({ length: MAX_UNCLEAR_TRIES }, unclear);
    expect(await after([...tries, okReport()])).toEqual([...tries.map(() => false), true]);
    expect(await after(Array.from({ length: 6 }, () => unavailable()))).toEqual(Array(6).fill(false));
    // A stretch summarized in between: the one that fails now is another.
    const moved = unavailable({ unclear: true }, { summarized: okReport().summarized });
    expect(await after([unclear(), unclear(), moved, unclear(), okReport()])).toEqual(Array(5).fill(false));
    // One stretch archived: the next is let three tries of its own, not archived on every run after.
    const archivedOne = unavailable({ unclear: true }, { archived: [{ from: "a", to: "b", events: 5 }] });
    expect(await after([...tries, archivedOne, unclear(), unclear(), unclear()])).toEqual([false, false, false, true, false, false, true]);
  });

  it("tells the owner of an archived stretch even while it waits", async () => {
    const reports = [unavailable({ unclear: true }), unavailable({ unclear: true }, { archived: [{ from: "a", to: "b", events: 5 }] })];
    const t = start(() => reports.shift()!);
    await t.refuse();
    t.clock.now += SUMMARY_WAIT_MS;
    await t.refuse();
    expect(String(t.deps.notifyOwner.mock.calls[1][0])).toMatch(/archived instead/);
  });

  it("ends when a turn gets through with room, not when one does over the threshold; other sessions never wait", async () => {
    const t = start(() => unavailable());
    await t.refuse();
    expect(await t.refuse("telegram:-100")).toBe(true);
    expect(t.fc.maybeStart("dm:owner", reading(960), "threshold")).toBe(false);
    expect(await t.refuse()).toBe(false);
    expect(t.fc.maybeStart("dm:owner", reading(300), "threshold")).toBe(false);
    expect(await t.refuse()).toBe(true);
  });
});

describe("waiting for a summary, as blocked() says it", () => {
  const START = new Date(2026, 10, 23, 15, 0).getTime();
  const KEY = "dm:owner";
  const noSummary = okReport({ ok: false, summarized: [], usageCurrent: true, errors: ["x"], summaryUnavailable: { reason: "limit", unclear: false } });
  function setup(compact: () => ForceCompactReport) {
    const clock = { now: START };
    const session = { id: "sdk-1" };
    const hold = vi.fn((key: string) => ({ key, release: () => {} }));
    const run = vi.fn<ForceCompactorDeps["compact"]>(async () => compact());
    const { deps } = makeDeps({ hold, compact: run, sdkSessionId: () => session.id, now: () => clock.now });
    const fc = new ForceCompactor(deps);
    const refuse = async () => {
      const started = fc.maybeStart(KEY, reading(1060, 1000, false, 0), "prompt-too-long");
      await fc.running(KEY);
      return started;
    };
    return { clock, session, deps, hold, run, fc, refuse };
  }
  const block = { reason: "waiting-for-summary", until: START + SUMMARY_WAIT_MS };
  /** Refused, with the summary model unavailable; the second refusal proves the session full. */
  async function waiting() {
    const t = setup(() => noSummary);
    await t.refuse();
    expect(t.fc.blocked(KEY)).toBeUndefined(); // its readings are capped: the next turn may get through
    expect(await t.refuse()).toBe(false);
    return t;
  }

  it("holds until its time to the millisecond, and the refused turn let in then starts a run", async () => {
    const t = await waiting();
    expect(t.fc.blocked(KEY)).toEqual(block);
    expect(t.fc.blocked("telegram:-100")).toBeUndefined();
    t.clock.now = block.until - 1;
    expect(t.fc.blocked(KEY)).toEqual(block);
    expect(await t.refuse()).toBe(false);

    const runs = t.run.mock.calls.length;
    t.clock.now = block.until;
    expect(t.fc.blocked(KEY)).toBeUndefined();
    expect(await t.refuse()).toBe(true);
    expect(t.run).toHaveBeenCalledTimes(runs + 1);
  });

  it("is over when a turn gets through, the file changes, the conversation starts over or the SDK session changes", async () => {
    const through = await waiting();
    through.fc.maybeStart(KEY, reading(960), "threshold"); // over the threshold still, but it ran
    expect(through.fc.blocked(KEY)).toBeUndefined();

    const compacted = await waiting();
    compacted.fc.fileChanged(KEY);
    expect(compacted.fc.blocked(KEY)).toBeUndefined();
    expect(await compacted.refuse()).toBe(true);

    const fresh = await waiting();
    fresh.fc.startedOver(KEY);
    expect(await fresh.refuse()).toBe(true);

    const changed = await waiting();
    changed.session.id = "sdk-2";
    expect(changed.fc.blocked(KEY)).toBeUndefined();
    expect(await changed.refuse()).toBe(true);
  });

  it("another kind of failed turn changes nothing, and neither does asking", async () => {
    const t = await waiting();
    t.fc.maybeStart(KEY, reading(1060, 1000, false, 0), "turn-failed");
    const calls = () => [t.hold.mock.calls, t.run.mock.calls, t.deps.notifyOwner.mock.calls, t.deps.queueNote.mock.calls].map((c) => c.length);
    const before = calls();
    for (let i = 0; i < 3; i++) expect(t.fc.blocked(KEY)).toEqual(block);
    expect(calls()).toEqual(before);
  });

  it("says so right after a run that could not summarize a session proven full", async () => {
    const reports = [okReport(), noSummary];
    const t = setup(() => reports.shift()!);
    await t.refuse();
    await t.refuse();
    expect(t.fc.blocked(KEY)).toEqual(block);
  });

  it("is not claimed for a session over the threshold whose turns get through", async () => {
    const t = setup(() => noSummary);
    t.fc.maybeStart(KEY, reading(990), "threshold");
    await t.fc.running(KEY);
    expect(t.fc.maybeStart(KEY, reading(990), "threshold")).toBe(false);
    expect(t.fc.blocked(KEY)).toBeUndefined();
  });
});

describe("the memory passes a forced compaction took (memory_runs)", () => {
  it("records only days before today, for the owner's DM only; today stays not due", async () => {
    const now = new Date(2026, 10, 23, 15, 0).getTime();
    const report = okReport({
      summarized: [{ from: "2026-11-21 22:00", to: "2026-11-22 18:00", events: 40 }],
      archived: [{ from: "2026-11-23 08:00", to: "2026-11-23 09:00", events: 3 }],
    });
    const dm = makeDeps({ compact: vi.fn(async () => report), memoryPassSkipped: vi.fn(), now: () => now });
    const fc = new ForceCompactor(dm.deps);
    fc.maybeStart("dm:owner", reading(970), "threshold");
    await fc.running("dm:owner");
    expect(dm.deps.memoryPassSkipped).toHaveBeenCalledWith(["2026-11-21", "2026-11-22"]);

    const onlyToday = makeDeps({ compact: vi.fn(async () => okReport({ summarized: [{ from: "2026-11-23 08:00", to: "2026-11-23 09:00", events: 3 }] })), memoryPassSkipped: vi.fn(), now: () => now });
    const ft = new ForceCompactor(onlyToday.deps);
    ft.maybeStart("dm:owner", reading(970), "threshold");
    await ft.running("dm:owner");
    expect(onlyToday.deps.memoryPassSkipped).not.toHaveBeenCalled();

    const group = makeDeps({ compact: vi.fn(async () => report), memoryPassSkipped: vi.fn(), now: () => now });
    const fg = new ForceCompactor(group.deps);
    fg.maybeStart("telegram:-100", reading(970), "threshold");
    await fg.running("telegram:-100");
    expect(group.deps.memoryPassSkipped).not.toHaveBeenCalled();
  });
});

describe("a session forced compaction cannot shrink: its automated turns are held (context-block.ts)", () => {
  type Timer = { fn: () => void; at: number; cleared: boolean; fired: boolean };
  const refusedReading = () => reading(990, 1000, false, 0);
  const nothingChanged = () => okReport({ ok: false, pruned: null, summarized: [], usageCapped: 0, errors: ["nothing could be compacted"] });

  /** The compactor with a real gate between them, one clock for both, and the gate's timers fired by moving it. */
  function gated(over: Parameters<typeof makeDeps>[0] = {}, enqueue: ContextBlockDeps["enqueue"] = async (_key, task) => task()) {
    let now = 10_000_000;
    const timers: Timer[] = [];
    const compact = vi.fn<ForceCompactorDeps["compact"]>(async () => okReport());
    const made = makeDeps({ now: () => now, persistedWindow: () => 1000, compact, ...over });
    const compactor: { fc?: InstanceType<typeof ForceCompactor> } = {};
    const gate: InstanceType<typeof ContextBlock> = new ContextBlock({
      enqueue,
      retryCompaction: (key): "started" | "busy" | "off" => compactor.fc?.retryBlocked(key) ?? "off",
      blockedBy: (key) => compactor.fc?.blocked(key),
      onBlocked: (key, reason) => compactor.fc?.tellPaused(key, reason),
      now: () => now,
      timers: {
        set: (fn, ms) => { const t: Timer = { fn, at: now + ms, cleared: false, fired: false }; timers.push(t); return t; },
        clear: (h) => { (h as Timer).cleared = true; },
      },
    });
    const fc = new ForceCompactor({ ...made.deps, gate });
    compactor.fc = fc;
    const advance = async (ms: number) => {
      now += ms;
      for (;;) {
        const due = timers.filter((t) => !t.cleared && !t.fired && t.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.fired = true;
        due.fn();
        await fc.running("dm:owner");
      }
    };
    const paused = () => made.deps.notifyOwner.mock.calls.filter((c) => /are paused until it fits again/.test(String(c[0])));
    /** A refused turn, then the run it starts (if it starts one). */
    const refusedTurn = async (key = "dm:owner") => {
      const started = fc.maybeStart(key, refusedReading(), "prompt-too-long");
      await fc.running(key);
      now += 60_000;
      return started;
    };
    /** The clock moves; no timer fires. */
    const skip = (ms: number) => { now += ms; };
    /** The gate's timers still to fire. */
    const armed = () => timers.filter((t) => !t.cleared && !t.fired);
    /** Fire a timer before its time, as Node may by a millisecond. */
    const fireEarly = async (t: Timer, ms: number) => {
      now = t.at - ms;
      t.fired = true;
      t.fn();
      await fc.running("dm:owner");
    };
    return { ...made, compact: made.deps.compact as typeof compact, fc, gate, advance, skip, paused, refusedTurn, armed, fireEarly, now: () => now };
  }

  it(`after ${FORCE_COMPACT_MAX_PER_HOUR} runs in an hour on a session still refused for size, holds its automated turns and tells the owner once`, async () => {
    const { fc, gate, deps, compact, paused, refusedTurn } = gated();
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) expect(await refusedTurn()).toBe(true);
    expect(gate.isBlocked("dm:owner")).toBe(false);
    // The fourth refused turn: the compactor gives up.
    expect(await refusedTurn()).toBe(false);
    expect(gate.state("dm:owner")).toMatchObject({ phase: "blocked", reason: "gave-up" });
    expect(paused()).toHaveLength(1);
    const text = String(paused()[0][0]);
    expect(text).toContain("your conversation");
    expect(text).toMatch(/your own messages still go through/);
    expect(text).toMatch(/tomo lcm daily/);
    // More refused turns (the owner's own): no second notice, no "keeps filling up" beside it, no compaction.
    const runs = compact.mock.calls.length;
    expect(await refusedTurn()).toBe(false);
    expect(await refusedTurn()).toBe(false);
    expect(paused()).toHaveLength(1);
    expect(deps.notifyOwner.mock.calls.filter((c) => /keeps filling up/.test(String(c[0])))).toHaveLength(0);
    expect(deps.compact).toHaveBeenCalledTimes(runs);
    expect(fc.running("dm:owner")).toBeUndefined();
  });

  it("in Chinese too", async () => {
    cfg.locale = "zh-Hans";
    try {
      const { paused, refusedTurn, deps } = gated();
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
      expect(paused()).toHaveLength(0);
      expect(deps.notifyOwner.mock.calls.filter((c) => /自动轮次.*先暂停/.test(String(c[0])))).toHaveLength(1);
    } finally {
      cfg.locale = undefined;
    }
  });

  it.each([
    [undefined, "⚠️ The context of your conversation is full, and Tomo could not compact it enough. Its automated turns (scheduled jobs, heartbeats, sub-session reports, system notices) are paused until it fits again; your own messages still go through. To fix it, run `tomo lcm prune-tools` and `tomo lcm daily` on that session, or start it fresh with /new. Tomo also tries again by itself."],
    ["zh-Hans", "⚠️ 你的对话的上下文满了，Tomo 自己压缩也没能压下来。在恢复之前，这里的自动轮次（定时任务、心跳、子会话汇报、系统通知）先暂停；你自己发的消息照常处理。解决办法：对该会话跑 `tomo lcm prune-tools` 和 `tomo lcm daily`，或用 /new 重开。Tomo 也会自己再试。"],
  ])("the paused notice (%s): what happened, that the owner's messages go through, what to do", async (locale, text) => {
    cfg.locale = locale;
    try {
      const { refusedTurn, deps } = gated();
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
      expect(String(deps.notifyOwner.mock.calls.at(-1)?.[0])).toBe(text);
    } finally {
      cfg.locale = undefined;
    }
  });

  it("names a dropped heartbeat in Chinese as the catalog does elsewhere", () => {
    cfg.locale = "zh-Hans";
    try {
      expect(heldDroppedNotice([{ key: "dm:owner", category: "heartbeat" }])).toContain("（心跳）");
    } finally {
      cfg.locale = undefined;
    }
  });

  describe("what a shutdown dropped (heldDroppedNotice)", () => {
    it("counts the dropped turns and names their kinds once each, in the order first seen", () => {
      expect(heldDroppedNotice([])).toBeNull();
      expect(heldDroppedNotice([{ key: "dm:owner", category: "heartbeat" }])).toBe(
        "⚠️ Tomo stopped while 1 automated turn (heartbeat) was paused for a full context. It was dropped and will not run after the restart. Scheduled jobs stay due.",
      );
      expect(heldDroppedNotice([
        { key: "dm:owner", category: "subsessionReport" },
        { key: "dm:owner", category: "heartbeat" },
        { key: "imessage:g", category: "subsessionReport" },
      ])).toBe(
        "⚠️ Tomo stopped while 3 automated turns (sub-session report and heartbeat) were paused for a full context. They were dropped and will not run after the restart. Scheduled jobs stay due.",
      );
    });

    it("in Chinese too", () => {
      cfg.locale = "zh-Hans";
      try {
        expect(heldDroppedNotice([{ key: "dm:owner", category: "systemNotice" }, { key: "dm:owner", category: "restartNotice" }])).toBe(
          "⚠️ Tomo 停止时，有 2 个自动轮次（系统通知和重启通知）因为上下文已满而在暂停中。它们已被丢弃，重启后不会运行。定时任务仍按计划。",
        );
      } finally {
        cfg.locale = undefined;
      }
    });
  });

  it("a give-up at the threshold, where turns still run, holds nothing: the notice is the old one", async () => {
    const { fc, gate, deps, paused } = gated();
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) {
      fc.maybeStart("dm:owner", reading(990), "threshold");
      await fc.running("dm:owner");
    }
    deps.notifyOwner.mockClear();
    expect(fc.maybeStart("dm:owner", reading(990), "threshold")).toBe(false);
    expect(gate.isBlocked("dm:owner")).toBe(false);
    expect(paused()).toHaveLength(0);
    expect(deps.notifyOwner.mock.calls.filter((c) => /keeps filling up/.test(String(c[0])))).toHaveLength(1);
  });

  it(`holds them after ${FORCE_COMPACT_FAILED_BLOCKS} runs in a row that failed without changing a session refused for size`, async () => {
    const { gate, deps, paused, refusedTurn } = gated({ compact: vi.fn(async () => nothingChanged()) });
    await refusedTurn();
    expect(gate.isBlocked("dm:owner")).toBe(false);
    expect(String(deps.notifyOwner.mock.calls[0][0])).toMatch(/could not compact it itself/);
    await refusedTurn();
    expect(gate.state("dm:owner")).toMatchObject({ phase: "blocked", reason: "failed" });
    // The second failure is told as the pause, once, not as a failure and a pause.
    expect(deps.notifyOwner).toHaveBeenCalledTimes(2);
    expect(paused()).toHaveLength(1);
  });

  it("a failed run at the threshold, or one that changed something, does not count towards it", async () => {
    const atThreshold = gated({ compact: vi.fn(async () => nothingChanged()) });
    for (let i = 0; i < FORCE_COMPACT_FAILED_BLOCKS; i++) {
      atThreshold.fc.maybeStart("dm:owner", reading(990), "threshold");
      await atThreshold.fc.running("dm:owner");
    }
    expect(atThreshold.gate.isBlocked("dm:owner")).toBe(false);

    const partial = gated({ compact: vi.fn(async () => okReport({ ok: false, usageCapped: 0, errors: ["archive rewrite: refused"] })) });
    for (let i = 0; i < FORCE_COMPACT_FAILED_BLOCKS; i++) await partial.refusedTurn();
    expect(partial.gate.isBlocked("dm:owner")).toBe(false);
  });

  it("never holds a sub-session's turns: its give-up is told as before", async () => {
    const { gate, deps, paused, refusedTurn } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn("task:s1");
    expect(gate.isBlocked("task:s1")).toBe(false);
    expect(paused()).toHaveLength(0);
    expect(deps.notifyOwner.mock.calls.filter((c) => /keeps filling up/.test(String(c[0])))).toHaveLength(1);
  });

  it("a turn that reaches the model opens it again", async () => {
    const { fc, gate, refusedTurn } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    expect(gate.isBlocked("dm:owner")).toBe(true);
    // Another kind of failure, or a result with no API call, opens nothing.
    fc.maybeStart("dm:owner", reading(300), "turn-failed");
    fc.maybeStart("dm:owner", reading(300, 1000, false, 0), "threshold");
    expect(gate.isBlocked("dm:owner")).toBe(true);
    fc.maybeStart("dm:owner", reading(300), "threshold");
    expect(gate.isBlocked("dm:owner")).toBe(false);
  });

  it("a turn the model answered opens it even when its usage reading could not be read", async () => {
    const { fc, gate, refusedTurn } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    expect(gate.isBlocked("dm:owner")).toBe(true);
    // getContextUsage() failed: the reading is an estimate, but the result says the API took tokens in.
    fc.maybeStart("dm:owner", reading(50, 1000, true), "threshold");
    expect(gate.isBlocked("dm:owner")).toBe(false);
    expect(fc.blocked("dm:owner")).toBeUndefined();
  });

  it("when the cooldown is over it compacts again by itself; a turn then tries it, and a turn that gets through opens the gate", async () => {
    const { fc, gate, deps, compact, advance, refusedTurn } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    const ran: string[] = [];
    const held = await gate.through("dm:owner", { kind: 'scheduled job "x"' }, async () => {
      ran.push("job");
      // The turn reached the model: what the live session reports at its end.
      fc.maybeStart("dm:owner", reading(400), "threshold");
      return true;
    });
    const runs = compact.mock.calls.length;
    deps.notifyOwner.mockClear();

    await advance(55 * 60_000);
    expect(deps.compact).toHaveBeenCalledTimes(runs);
    expect(ran).toEqual([]);
    await advance(10 * 60_000);
    expect(deps.compact).toHaveBeenCalledTimes(runs + 1);
    // No turn ran before it: no reading to calibrate on.
    expect(deps.compact).toHaveBeenLastCalledWith(expect.objectContaining({ key: "dm:owner", contextUsed: undefined, contextMax: 1000 }));
    await vi.waitFor(() => expect(ran).toEqual(["job"]));
    expect(typeof held === "boolean" ? held : await held.deferred).toBe(true);
    expect(gate.isBlocked("dm:owner")).toBe(false);
    // The owner hears that it worked, in one notice with what the block's end let run.
    await vi.waitFor(() => expect(deps.notifyOwner).toHaveBeenCalled());
    expect(deps.notifyOwner.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^🗜️ The context of your conversation was full \(100%\), so Tomo compacted it itself — now about 40%\..* Its automated turns are back on\. 1 paused turn ran\.$/),
    ]);
  });

  it("a retry that does not help says nothing more to the owner, and the turn that tried is the only one spent", async () => {
    const { fc, gate, deps, compact, advance, refusedTurn } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    const ran: string[] = [];
    const probe = async (name: string) => gate.through("dm:owner", { kind: name }, async () => {
      ran.push(name);
      fc.maybeStart("dm:owner", refusedReading(), "prompt-too-long");
      return false;
    });
    await probe("a");
    await probe("b");
    deps.notifyOwner.mockClear();
    const runs = compact.mock.calls.length;

    await advance(65 * 60_000);
    await vi.waitFor(() => expect(ran).toEqual(["a"]));
    expect(deps.compact).toHaveBeenCalledTimes(runs + 1);
    expect(gate.state("dm:owner")).toMatchObject({ phase: "blocked", held: ["b"] });
    // Refused again: no compaction on the spot, and nothing told.
    expect(fc.running("dm:owner")).toBeUndefined();
    expect(deps.notifyOwner).not.toHaveBeenCalled();

    // A scheduled retry whose compaction fails is silent too.
    compact.mockImplementation(async () => nothingChanged());
    await advance(31 * 60_000);
    expect(deps.compact).toHaveBeenCalledTimes(runs + 2);
    expect(deps.notifyOwner).not.toHaveBeenCalled();
    expect(ran).toEqual(["a"]);
  });

  it("says in one place why it cannot make a session fit, and until when: what the gate asks before each automated turn", async () => {
    const { fc, gate, refusedTurn, now } = gated();
    expect(fc.blocked("dm:owner")).toBeUndefined();
    const first = now();
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    // Three runs that each changed the file: the next turn judges the last one.
    expect(fc.blocked("dm:owner")).toBeUndefined();
    await refusedTurn();
    expect(fc.blocked("dm:owner")).toEqual({ reason: "gave-up", until: first + 60 * 60_000 });
    // Turns still run at the threshold, and a sub-session is not the gate's.
    expect(fc.blocked("telegram:-1")).toBeUndefined();
    expect(fc.blocked("task:s1")).toBeUndefined();
    fc.maybeStart("dm:owner", reading(300), "threshold");
    expect(fc.blocked("dm:owner")).toBeUndefined();
    expect(gate.isBlocked("dm:owner")).toBe(false);
  });

  it("forced compaction turned off while a session is held: a turn the model answered still opens it", async () => {
    const { fc, gate, refusedTurn } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    cfg.lcm.forceCompactAtPct = 0;
    expect(fc.maybeStart("dm:owner", reading(300), "threshold")).toBe(false);
    expect(gate.isBlocked("dm:owner")).toBe(false);
  });

  it("a retry that the compactor started and that then threw is asked for again: the block does not wait for the owner", async () => {
    const { gate, advance, refusedTurn, deps } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    expect(gate.isBlocked("dm:owner")).toBe(true);
    // The next run's release throws: the run rejects, and nothing reports its end to the gate.
    const hold = vi.mocked(deps.hold);
    hold.mockImplementation((key: string) => ({ key, release: () => { throw new Error("boom"); } }));
    await advance(60 * 60_000);
    const holds = hold.mock.calls.length;
    await advance(5 * 60 * 60_000);
    expect(hold.mock.calls.length).toBeGreaterThan(holds);
    expect(gate.isBlocked("dm:owner")).toBe(true);
  });

  describe("the owner hears that a block ended (resumed)", () => {
    const resumed = (deps: { notifyOwner: { mock: { calls: unknown[][] } } }) =>
      deps.notifyOwner.mock.calls.map((c) => String(c[0])).filter((t) => /back on|自动轮次已恢复/.test(t));
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    /** Gives up, holds `n` turns (each a scheduled job, `late` the ones too late), and returns them. */
    async function heldSession(n: number, late: number[] = [], over: Parameters<typeof gated>[0] = {}) {
      const w = gated(over);
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await w.refusedTurn();
      const ends = [];
      for (let i = 0; i < n; i++) ends.push(await w.gate.through("dm:owner", { kind: `job${i}`, late: () => late.includes(i) }, async () => true));
      w.deps.notifyOwner.mockClear();
      return { ...w, ends };
    }
    const answered = (w: Awaited<ReturnType<typeof heldSession>>) => { w.fc.maybeStart("dm:owner", reading(400), "threshold"); };

    it("one line once what it held has run: it fits again, and how many ran", async () => {
      const w = await heldSession(2);
      answered(w);
      await settle();
      expect(resumed(w.deps)).toEqual(["✅ The context of your conversation fits again, and its automated turns are back on. 2 paused turns ran."]);
    });

    it("counts the scheduled jobs skipped as too late, leaving out a part that is zero", async () => {
      const w = await heldSession(2, [0, 1]);
      answered(w);
      await settle();
      expect(resumed(w.deps)).toEqual(["✅ The context of your conversation fits again, and its automated turns are back on. 2 scheduled jobs were skipped as too late."]);
    });

    it("in Chinese too", async () => {
      cfg.locale = "zh-Hans";
      try {
        const w = await heldSession(3, [2]);
        answered(w);
        await settle();
        expect(resumed(w.deps)).toEqual(["✅ 你的对话的上下文又放得下了，自动轮次已恢复。 暂停的轮次中有 2 个已运行。 有 1 个定时任务因为太晚而跳过。"]);
      } finally {
        cfg.locale = undefined;
      }
    });

    it("not when nothing was held", async () => {
      const w = await heldSession(0);
      answered(w);
      await settle();
      expect(w.gate.isBlocked("dm:owner")).toBe(false);
      expect(resumed(w.deps)).toEqual([]);
    });

    it("not when the owner ended it: /new, /rewind", async () => {
      const a = await heldSession(1);
      a.fc.startedOver("dm:owner");
      await settle();
      expect(resumed(a.deps)).toEqual([]);

      const b = await heldSession(1);
      b.fc.fileChanged("dm:owner", true);
      // The held turn tried the rewound session and got an answer.
      answered(b);
      await settle();
      expect(b.gate.isBlocked("dm:owner")).toBe(false);
      expect(resumed(b.deps)).toEqual([]);
    });

    it("a /rewind that did not help: a later end is told", async () => {
      const w = await heldSession(2);
      // The rewound file is tried by the first held turn, which is refused again.
      w.fc.fileChanged("dm:owner", true);
      // That probe ran and was refused: the first held turn's run reported nothing, so refuse by hand.
      w.fc.maybeStart("dm:owner", refusedReading(), "prompt-too-long");
      expect(w.gate.isBlocked("dm:owner")).toBe(true);
      answered(w);
      await settle();
      expect(resumed(w.deps)).toHaveLength(1);
    });

    it("not when the paused notice was not sent for this block, and a block that comes and goes says so once an hour", async () => {
      const w = await heldSession(1);
      answered(w);
      await settle();
      expect(resumed(w.deps)).toHaveLength(1);
      // Full again within the hour: neither paused nor resumed is told.
      await w.refusedTurn();
      expect(w.gate.isBlocked("dm:owner")).toBe(true);
      await w.gate.through("dm:owner", { kind: "job" }, async () => true);
      answered(w);
      await settle();
      expect(w.gate.isBlocked("dm:owner")).toBe(false);
      expect(w.paused()).toHaveLength(0);
      expect(resumed(w.deps)).toHaveLength(1);
    });

    it("a block that outlasts the hour: the resumed notice starts the hour again, so a block right after is not told", async () => {
      const w = await heldSession(1);
      w.skip(61 * 60_000);
      answered(w);
      await settle();
      expect(resumed(w.deps)).toHaveLength(1);
      // The hour's compactions are spent again before it blocks.
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await w.refusedTurn();
      expect(w.gate.isBlocked("dm:owner")).toBe(true);
      expect(w.paused()).toHaveLength(0);
    });

    it("a block that comes back before what it held has run is one block: its one end is the owner's when the owner ended it", async () => {
      let release!: () => void;
      const slot = new Promise<void>((r) => { release = r; });
      const w = gated({}, (_key, task) => slot.then(task));
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await w.refusedTurn();
      let ran = 0;
      void w.gate.through("dm:owner", { kind: "job" }, async () => { ran++; return true; });
      // A turn gets through; the held job waits for its slot, and the session is refused again first.
      w.fc.maybeStart("dm:owner", reading(400), "threshold");
      await w.refusedTurn();
      expect(w.gate.isBlocked("dm:owner")).toBe(true);
      // The owner starts over: this block's end is theirs.
      w.fc.startedOver("dm:owner", "/new");
      w.deps.notifyOwner.mockClear();
      release();
      await settle();
      expect(ran).toBe(1);
      expect(resumed(w.deps)).toEqual([]);
    });

    it("for a group, the group's name, to the owner", async () => {
      const w = gated({ groupTitle: () => "Book club" });
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await w.refusedTurn("telegram:-1");
      await w.gate.through("telegram:-1", { kind: "job" }, async () => true);
      w.deps.notifyOwner.mockClear();
      w.fc.maybeStart("telegram:-1", reading(400), "threshold");
      await settle();
      expect(resumed(w.deps)).toEqual(["✅ The context of the group “Book club” fits again, and its automated turns are back on. 1 paused turn ran."]);
    });
  });

  it("each session is told it is paused on its own: one session's notice does not silence another's", async () => {
    const { refusedTurn, paused } = gated({ groupTitle: () => "Book club" });
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn("dm:owner");
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn("telegram:-1");
    expect(paused().map((c) => String(c[0]))).toEqual([
      expect.stringContaining("your conversation"),
      expect.stringContaining("Book club"),
    ]);
  });

  it("a refusal for size that reports tokens in does not open the gate: what it holds stays held", async () => {
    const { fc, gate, refusedTurn } = gated();
    for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    let ran = false;
    void gate.through("dm:owner", { kind: "job" }, async () => { ran = true; return true; });
    fc.maybeStart("dm:owner", reading(990, 1000, false, 700), "prompt-too-long");
    for (let i = 0; i < 100; i++) await Promise.resolve();
    expect(gate.isBlocked("dm:owner")).toBe(true);
    expect(ran).toBe(false);
  });

  it("reads the clock when asked, not as it was when built", () => {
    const fc = new ForceCompactor(makeDeps().deps);
    vi.useFakeTimers({ now: new Date("2031-05-01T10:00:00Z") });
    try {
      expect((fc as unknown as { now: () => number }).now()).toBe(Date.parse("2031-05-01T10:00:00Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  describe("the key's turns run on OpenCode (turnsOnOpencode)", () => {
    it("a held session that hands off to OpenCode opens, and what the compactor knew of the Claude conversation left behind is dropped", async () => {
      const { fc, gate, refusedTurn } = gated();
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
      expect(gate.isBlocked("dm:owner")).toBe(true);
      fc.turnsOnOpencode("dm:owner");
      expect(gate.isBlocked("dm:owner")).toBe(false);
      expect(fc.blocked("dm:owner")).toBeUndefined();
    });

    it("a key the compactor knows nothing of is left as it is: a run in progress keeps its result", async () => {
      const { fc, deps } = gated();
      const conversations = (fc as unknown as { conversations: Map<string, number> }).conversations;
      fc.turnsOnOpencode("dm:owner");
      expect(conversations.get("dm:owner")).toBeUndefined();
      expect(deps.compact).not.toHaveBeenCalled();
    });
  });

  describe("the owner is told once", () => {
    it("a session that opens and is refused again within the hour is not told again; a block an hour later is", async () => {
      const { fc, gate, paused, refusedTurn, skip } = gated();
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
      expect(paused()).toHaveLength(1);
      fc.maybeStart("dm:owner", reading(500), "threshold");
      expect(gate.isBlocked("dm:owner")).toBe(false);
      await refusedTurn();
      expect(gate.isBlocked("dm:owner")).toBe(true);
      expect(paused()).toHaveLength(1);

      fc.maybeStart("dm:owner", reading(500), "threshold");
      skip(61 * 60_000);
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
      expect(gate.isBlocked("dm:owner")).toBe(true);
      expect(paused()).toHaveLength(2);
    });

    it("a give-up while its block is still on, past the hour, is the same block: not told again", async () => {
      const { deps } = makeDeps({ persistedWindow: () => 1000, compact: vi.fn(async () => okReport({ pruned: null, summarized: [], usageCapped: 0 })) });
      let now = 10_000_000;
      let blocked = false;
      const gate = {
        block: vi.fn(() => { const began = !blocked; blocked = true; return began; }),
        compacted: vi.fn(), open: vi.fn(), isBlocked: () => blocked,
        // Its retry is due each time: the refused turn may compact.
        refused: vi.fn((): "go" | "wait" => "go"),
      };
      const fc = new ForceCompactor({ ...deps, gate, now: () => now });
      const paused = () => deps.notifyOwner.mock.calls.filter((c) => /are paused until it fits again/.test(String(c[0])));
      const refused = async () => { fc.maybeStart("dm:owner", reading(990, 1000, false, 0), "prompt-too-long"); await fc.running("dm:owner"); now += 60_000; };
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refused();
      expect(gate.block).toHaveBeenCalledTimes(1);
      expect(paused()).toHaveLength(1);
      now += 2 * 60 * 60_000;
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refused();
      expect(gate.block).toHaveBeenCalledTimes(2);
      expect(paused()).toHaveLength(1);
    });

    it("a wait for the summary model has its own notice: the pause is not told beside it", () => {
      const { fc, paused } = gated();
      fc.tellPaused("dm:owner", "waiting-for-summary");
      expect(paused()).toHaveLength(0);
      fc.tellPaused("dm:owner", "failed");
      expect(paused()).toHaveLength(1);
    });

    it("a refused turn that starts the block's compaction once its retry is due says nothing when it fails", async () => {
      const { gate, deps, compact, refusedTurn, skip, fc } = gated();
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
      expect(gate.isBlocked("dm:owner")).toBe(true);
      deps.notifyOwner.mockClear();
      compact.mockImplementation(async () => nothingChanged());
      const runs = compact.mock.calls.length;
      // The retry is due; the owner's turn is refused before the timer fires.
      skip(60 * 60_000);
      expect(await refusedTurn()).toBe(true);
      expect(compact).toHaveBeenCalledTimes(runs + 1);
      expect(fc.running("dm:owner")).toBeUndefined();
      expect(deps.notifyOwner).not.toHaveBeenCalled();
      // One that changed the file and is still refused after it says nothing either.
      compact.mockImplementation(async () => okReport());
      skip(60 * 60_000);
      expect(await refusedTurn()).toBe(true);
      await refusedTurn();
      expect(deps.notifyOwner).not.toHaveBeenCalled();
    });
  });

  it("a /rewind or a compact the session loaded ends the refusal: the gate does not close on the file as it was", async () => {
    const { fc, gate, paused, refusedTurn } = gated({ compact: vi.fn(async () => okReport({ pruned: null, summarized: [], usageCapped: 0 })) });
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    expect(fc.blocked("dm:owner")).toMatchObject({ reason: "gave-up" });
    fc.fileChanged("dm:owner");
    expect(fc.blocked("dm:owner")).toBeUndefined();
    const run = vi.fn(async () => true);
    await gate.through("dm:owner", { kind: "heartbeat" }, run);
    expect(run).toHaveBeenCalledOnce();
    expect(paused()).toHaveLength(0);
  });

  describe("the conversation starts over (/new)", () => {
    it("forgets the old conversation's refusal and its runs: the gate opens, and a refused turn in the new one is compacted, not given up on", async () => {
      const { fc, gate, paused, refusedTurn } = gated();
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
      expect(gate.isBlocked("dm:owner")).toBe(true);
      fc.startedOver("dm:owner");
      expect(gate.isBlocked("dm:owner")).toBe(false);
      expect(fc.blocked("dm:owner")).toBeUndefined();
      const run = vi.fn(async () => true);
      await gate.through("dm:owner", { kind: "heartbeat" }, run);
      expect(run).toHaveBeenCalledOnce();
      expect(await refusedTurn()).toBe(true);
      expect(paused()).toHaveLength(1);
    });

    it("a result that waited for the next turn is not told of the new conversation", async () => {
      const { fc, deps, refusedTurn } = gated();
      await refusedTurn();
      deps.notifyOwner.mockClear();
      fc.startedOver("dm:owner");
      fc.maybeStart("dm:owner", reading(100), "threshold");
      expect(deps.notifyOwner).not.toHaveBeenCalled();
    });

    it("a run still going when it starts over keeps nothing and tells nothing when it ends", async () => {
      const { fc, gate, deps } = gated({ compact: vi.fn(async () => nothingChanged()) });
      for (let i = 0; i < FORCE_COMPACT_FAILED_BLOCKS; i++) {
        expect(fc.maybeStart("dm:owner", refusedReading(), "prompt-too-long")).toBe(true);
        fc.startedOver("dm:owner");
        await fc.running("dm:owner");
      }
      expect(deps.notifyOwner).not.toHaveBeenCalled();
      expect(gate.isBlocked("dm:owner")).toBe(false);
      expect(fc.blocked("dm:owner")).toBeUndefined();
    });
  });

  it("a run that changed nothing leaves the refusal standing: at the hourly limit the gate closes on the next automated turn, and the owner is told once", async () => {
    const { fc, gate, paused, refusedTurn } = gated({ compact: vi.fn(async () => okReport({ pruned: null, summarized: [], usageCapped: 0 })) });
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) await refusedTurn();
    expect(gate.isBlocked("dm:owner")).toBe(false);
    expect(fc.blocked("dm:owner")).toMatchObject({ reason: "gave-up" });
    const run = vi.fn(async () => true);
    const end = await gate.through("dm:owner", { kind: "heartbeat" }, run);
    expect(run).not.toHaveBeenCalled();
    expect(typeof end).toBe("object");
    expect(gate.state("dm:owner")).toMatchObject({ phase: "blocked", reason: "gave-up", held: ["heartbeat"] });
    await vi.waitFor(() => expect(paused()).toHaveLength(1));
    // The give-up that follows a refused turn is the same block: not told twice.
    await refusedTurn();
    expect(paused()).toHaveLength(1);
  });

  describe("waiting for the summary model (waiting-for-summary)", () => {
    const HOUR = 60 * 60_000;
    const waitingNotices = (deps: { notifyOwner: { mock: { calls: unknown[][] } } }) =>
      deps.notifyOwner.mock.calls.map((c) => String(c[0])).filter((t) => /summary model is unavailable/.test(t));
    const noSummary = (over: Partial<NonNullable<ForceCompactReport["summaryUnavailable"]>> = {}) => okReport({
      ok: false, pruned: null, summarized: [], usageCapped: 1, reachedSafe: false, afterTokens: 900, errors: ["summary temporarily unavailable"],
      summaryUnavailable: { reason: "limit", unclear: false, ...over },
    });
    /** A first run that fits by its estimate, then a refusal that proves it low, whose run finds the summary model unavailable. */
    async function waitingAndHeld(second: ForceCompactReport = noSummary()) {
      const reports = [okReport(), second];
      const w = gated({ compact: vi.fn(async () => reports.shift() ?? okReport()) });
      expect(await w.refusedTurn()).toBe(true);
      expect(await w.refusedTurn()).toBe(true);
      expect(w.compact.mock.calls.map(([a]) => a.provenOver)).toEqual([false, true]);
      return w;
    }
    /** An automated turn through the gate; when it runs, its end is what the live session reports. */
    const automated = (w: ReturnType<typeof gated>, ran: string[], name: string, fits = true) => w.gate.through("dm:owner", { kind: name }, async () => {
      ran.push(name);
      if (fits) w.fc.maybeStart("dm:owner", reading(400), "threshold");
      else w.fc.maybeStart("dm:owner", refusedReading(), "prompt-too-long");
      return fits;
    });

    it("holds the automated turns on one schedule, and the gate opens once the retry's summary makes the session fit", async () => {
      const w = await waitingAndHeld();
      const waitEnd = w.now() - 60_000 + SUMMARY_WAIT_MS;
      expect(w.gate.state("dm:owner")).toMatchObject({ phase: "blocked", reason: "waiting-for-summary" });
      expect(w.fc.blocked("dm:owner")).toEqual({ reason: "waiting-for-summary", until: waitEnd });
      // Told once, as the wait began, in place of the paused notice.
      expect(waitingNotices(w.deps)).toHaveLength(1);
      expect(waitingNotices(w.deps)[0]).toMatch(/automated turns .* wait until it fits again; your own messages still go through/);
      expect(w.paused()).toHaveLength(0);

      const ran: string[] = [];
      const held = await automated(w, ran, "heartbeat");
      expect(ran).toEqual([]);
      // The owner's own turns are refused meanwhile: no compaction on the spot, nothing told.
      expect(await w.refusedTurn()).toBe(false);
      expect(await w.refusedTurn()).toBe(false);
      expect(w.compact).toHaveBeenCalledTimes(2);

      await w.advance(waitEnd - w.now() - 1);
      expect(w.compact).toHaveBeenCalledTimes(2);
      expect(ran).toEqual([]);
      // The model is back: the schedule's step at the wait's end compacts, still told the estimate was low.
      await w.advance(1);
      expect(w.compact).toHaveBeenCalledTimes(3);
      expect(w.compact.mock.calls[2][0]).toMatchObject({ provenOver: true, contextUsed: undefined });
      await vi.waitFor(() => expect(ran).toEqual(["heartbeat"]));
      expect(typeof held === "boolean" ? held : await held.deferred).toBe(true);
      expect(w.gate.isBlocked("dm:owner")).toBe(false);
      expect(w.fc.blocked("dm:owner")).toBeUndefined();
      // The first run's verdict, the wait, then the compaction's own notice with the block's end (the owner was told turns wait); no paused notice.
      await vi.waitFor(() => expect(w.deps.notifyOwner).toHaveBeenCalledTimes(3));
      expect(w.deps.notifyOwner.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringMatching(/next turn was still refused/),
        expect.stringMatching(/summary model is unavailable.*keeps trying until the model is back/),
        expect.stringMatching(/compacted it itself — now about 40%\..* Its automated turns are back on\. 1 paused turn ran\.$/),
      ]);
      expect(w.paused()).toHaveLength(0);
      // Nothing else is armed: time passing starts nothing.
      await w.advance(10 * HOUR);
      expect(w.compact).toHaveBeenCalledTimes(3);
    });

    it("a retry that meets the limit again pushes the schedule on, quietly: never counted toward the hour, never a doubling step", async () => {
      const w = await waitingAndHeld();
      const ran: string[] = [];
      await automated(w, ran, "heartbeat");
      w.compact.mockImplementation(async () => noSummary());
      const runs = w.compact.mock.calls.length;
      for (let i = 1; i <= FORCE_COMPACT_MAX_PER_HOUR + 2; i++) {
        await w.advance(SUMMARY_WAIT_MS);
        expect(w.compact).toHaveBeenCalledTimes(runs + i);
        expect(w.gate.state("dm:owner")).toMatchObject({ phase: "blocked", held: ["heartbeat"] });
      }
      expect(w.fc.blocked("dm:owner")).toMatchObject({ reason: "waiting-for-summary" });
      expect(ran).toEqual([]);
      expect(waitingNotices(w.deps)).toHaveLength(1);
      expect(w.paused()).toHaveLength(0);
    });

    it("a retry the gate asks for before the wait is over starts nothing, and moves the schedule's next step to the wait's end", async () => {
      const w = await waitingAndHeld();
      const until = w.fc.blocked("dm:owner")!.until!;
      expect(w.fc.retryBlocked("dm:owner")).toBe("busy");
      expect(w.compact).toHaveBeenCalledTimes(2);
      await w.advance(until - w.now() - 1);
      expect(w.compact).toHaveBeenCalledTimes(2);
      await w.advance(1);
      expect(w.compact).toHaveBeenCalledTimes(3);
    });

    it("a retry timer that fires before the wait's end leaves one armed, and the compaction runs at the wait's end", async () => {
      const w = await waitingAndHeld();
      const until = w.fc.blocked("dm:owner")!.until!;
      const timer = w.armed().find((t) => t.at === until);
      expect(timer).toBeDefined();
      await w.fireEarly(timer!, 1);
      expect(w.compact).toHaveBeenCalledTimes(2);
      expect(w.armed().map((t) => t.at)).toContain(until);
      await w.advance(1);
      expect(w.compact).toHaveBeenCalledTimes(3);
    });

    it("the owner told that turns wait hears that they are back when a turn gets through; in Chinese the wait's notice says it keeps trying", async () => {
      const w = await waitingAndHeld();
      await w.gate.through("dm:owner", { kind: "heartbeat" }, async () => true);
      w.fc.maybeStart("dm:owner", reading(300), "threshold");
      await vi.waitFor(() => expect(w.deps.notifyOwner.mock.calls.map((c) => String(c[0]))).toContainEqual(
        "✅ The context of your conversation fits again, and its automated turns are back on. 1 paused turn ran.",
      ));
      cfg.locale = "zh-Hans";
      try {
        const zh = await waitingAndHeld();
        expect(waitingNotices(zh.deps)).toHaveLength(0);
        expect(zh.deps.notifyOwner.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/并一直重试到模型恢复/));
      } finally {
        cfg.locale = undefined;
      }
    });

    it("the limit resets later than the schedule's own step: the step waits for the reset, and the retry then makes it fit", async () => {
      const resetIn = 2 * HOUR;
      const w = gated();
      const reports = [okReport(), noSummary({ resetsAt: w.now() + 60_000 + resetIn })];
      w.compact.mockImplementation(async () => reports.shift() ?? okReport());
      await w.refusedTurn();
      await w.refusedTurn();
      const resetAt = w.now() - 60_000 + resetIn;
      expect(w.fc.blocked("dm:owner")).toEqual({ reason: "waiting-for-summary", until: resetAt + 60_000 });
      expect(waitingNotices(w.deps)[0]).toMatch(/tries again after/);
      const ran: string[] = [];
      await automated(w, ran, "job");
      await w.advance(resetAt - w.now());
      expect(w.compact).toHaveBeenCalledTimes(2);
      expect(ran).toEqual([]);
      await w.advance(60_000);
      expect(w.compact).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => expect(ran).toEqual(["job"]));
      expect(w.gate.isBlocked("dm:owner")).toBe(false);
    });

    it("a turn that gets through with room meanwhile opens the gate and ends the wait: the next refusal compacts at once", async () => {
      const w = await waitingAndHeld();
      const ran: string[] = [];
      await automated(w, ran, "heartbeat");
      w.fc.maybeStart("dm:owner", reading(300), "threshold");
      expect(w.gate.isBlocked("dm:owner")).toBe(false);
      await vi.waitFor(() => expect(ran).toEqual(["heartbeat"]));
      expect(w.fc.blocked("dm:owner")).toBeUndefined();
      expect(await w.refusedTurn()).toBe(true);
      expect(w.compact).toHaveBeenCalledTimes(3);
    });

    it("an unproven first run that meets the limit leaves the next turn to tell; refused, that turn closes the gate on the same wait", async () => {
      const w = gated({ compact: vi.fn(async () => okReport({ ...noSummary(), pruned: { entries: 1, chars: 10 } })) });
      expect(await w.refusedTurn()).toBe(true);
      expect(w.gate.isBlocked("dm:owner")).toBe(false);
      expect(w.fc.blocked("dm:owner")).toBeUndefined();
      expect(waitingNotices(w.deps)).toHaveLength(1);
      // Nothing is held yet: the notice does not say so.
      expect(waitingNotices(w.deps)[0]).not.toMatch(/automated turns/);
      expect(await w.refusedTurn()).toBe(false);
      expect(w.gate.state("dm:owner")).toMatchObject({ phase: "blocked", reason: "waiting-for-summary" });
      expect(w.compact).toHaveBeenCalledTimes(1);
      expect(waitingNotices(w.deps)).toHaveLength(1);
      expect(w.paused()).toHaveLength(0);
    });

    it("a block the owner was told of already: its retry that ends waiting is not told again", async () => {
      const w = gated();
      for (let i = 0; i <= FORCE_COMPACT_MAX_PER_HOUR; i++) await w.refusedTurn();
      expect(w.paused()).toHaveLength(1);
      w.compact.mockImplementation(async () => noSummary());
      await w.advance(HOUR);
      expect(w.compact).toHaveBeenCalledTimes(FORCE_COMPACT_MAX_PER_HOUR + 1);
      expect(w.fc.blocked("dm:owner")).toMatchObject({ reason: "waiting-for-summary" });
      expect(waitingNotices(w.deps)).toHaveLength(0);
      expect(w.paused()).toHaveLength(1);
    });
  });
});
