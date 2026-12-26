import { beforeEach, describe, expect, it, vi } from "vitest";

const { cfg } = vi.hoisted(() => ({ cfg: { lcm: { forceCompactAtPct: 95 }, locale: undefined as string | undefined } }));
vi.mock("../src/config.js", () => ({ config: cfg }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { ForceCompactor, FORCE_COMPACT_MAX_PER_HOUR, MAX_UNCLEAR_TRIES, SUMMARY_WAIT_MS, sessionNote, memoryPassNote } = await import("../src/agent/force-compactor.js");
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
    expect(await turns(["refused", (fc) => fc.noteCompacted("dm:owner"), "refused"])).toEqual([false, false]);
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
    expect(String(t.deps.notifyOwner.mock.calls[0][0])).toMatch(/summary model is unavailable.*tries again on the first message after/);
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

describe("blocked", () => {
  const START = new Date(2026, 10, 23, 15, 0).getTime();
  const HOUR = 60 * 60_000;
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
  /** Refused, with the summary model unavailable; the second refusal proves the session full. */
  async function waiting() {
    const t = setup(() => noSummary);
    await t.refuse();
    expect(t.fc.blocked(KEY)).toBeUndefined(); // its readings are capped: the next turn may get through
    expect(await t.refuse()).toBe(false);
    return { ...t, block: { reason: "waiting-for-summary", until: START + SUMMARY_WAIT_MS } };
  }
  async function gaveUp() {
    const t = setup(() => okReport());
    for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) { await t.refuse(); t.clock.now += 60_000; }
    expect(t.fc.blocked(KEY)).toBeUndefined(); // the last run is not judged yet
    expect(await t.refuse()).toBe(false);
    return { ...t, block: { reason: "gave-up", until: START + HOUR } };
  }

  describe.each([["waiting for a summary", waiting], ["given up", gaveUp]])("%s", (_what, state) => {
    it("holds until its time to the millisecond, and the refused turn let in then starts a run", async () => {
      const t = await state();
      expect(t.fc.blocked(KEY)).toEqual(t.block);
      expect(t.fc.blocked("telegram:-100")).toBeUndefined();
      t.clock.now = t.block.until - 1;
      expect(t.fc.blocked(KEY)).toEqual(t.block);
      expect(await t.refuse()).toBe(false);
      expect(t.fc.blocked(KEY)).toEqual(t.block);

      const runs = t.run.mock.calls.length;
      t.clock.now = t.block.until;
      expect(t.fc.blocked(KEY)).toBeUndefined();
      expect(await t.refuse()).toBe(true);
      expect(t.run).toHaveBeenCalledTimes(runs + 1);
    });

    it("is over when a turn gets through, someone else compacts, the session changes or the feature is off", async () => {
      const through = await state();
      through.fc.maybeStart(KEY, reading(960), "threshold"); // over the threshold still, but it ran
      expect(through.fc.blocked(KEY)).toBeUndefined();

      const compacted = await state();
      compacted.fc.noteCompacted(KEY);
      expect(compacted.fc.blocked(KEY)).toBeUndefined();

      const changed = await state();
      changed.session.id = "sdk-2";
      expect(changed.fc.blocked(KEY)).toBeUndefined();

      const off = await state();
      cfg.lcm.forceCompactAtPct = 0;
      expect(off.fc.blocked(KEY)).toBeUndefined();
      cfg.lcm.forceCompactAtPct = 95;
    });

    it("another kind of failed turn changes nothing, and neither does asking", async () => {
      const t = await state();
      t.fc.maybeStart(KEY, reading(1060, 1000, false, 0), "turn-failed");
      const calls = () => [t.hold.mock.calls, t.run.mock.calls, t.deps.notifyOwner.mock.calls, t.deps.queueNote.mock.calls].map((c) => c.length);
      const before = calls();
      t.clock.now = t.block.until;
      for (let i = 0; i < 3; i++) expect(t.fc.blocked(KEY)).toBeUndefined();
      t.clock.now = t.block.until - 1;
      expect(t.fc.blocked(KEY)).toEqual(t.block);
      expect(calls()).toEqual(before);
    });
  });

  it("says so right after a run that could not summarize a session proven full", async () => {
    const reports = [okReport(), noSummary];
    const t = setup(() => reports.shift()!);
    await t.refuse();
    await t.refuse();
    expect(t.fc.blocked(KEY)).toEqual({ reason: "waiting-for-summary", until: START + SUMMARY_WAIT_MS });
  });

  it("is not claimed for a session over the threshold whose turns get through", async () => {
    const t = setup(() => noSummary);
    t.fc.maybeStart(KEY, reading(990), "threshold");
    await t.fc.running(KEY);
    expect(t.fc.maybeStart(KEY, reading(990), "threshold")).toBe(false);
    expect(t.fc.blocked(KEY)).toBeUndefined();
  });

  it("a new conversation does not wait for the old one's summary", async () => {
    const t = await waiting();
    t.session.id = "sdk-2";
    expect(await t.refuse()).toBe(true);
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
