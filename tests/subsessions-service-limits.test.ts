import { describe, expect, it, vi } from "vitest";
import { flush } from "./helpers/subsession-harness.js";
import { EXTERNAL_WAIT_CHECK_MS } from "../src/agent/subsessions/service.js";
import { SETTLE_RETRY_MS } from "../src/agent/subsessions/turn-plan.js";
import { QUOTA_PASS_FALLBACK_MS, PENDING_INPUT_MAX, appendInput, HARNESS } from "../src/agent/subsessions/types.js";
import { harness, noticeNotes, spawn, useTempTable, working, type Harness } from "./helpers/subsessions-service-harness.js";

useTempTable();

describe("SubsessionService: the wall-clock cap", () => {
  const HOUR = 3_600_000;
  it("pauses a task for the owner once it has been active on its own past maxActiveHours; the owner's word buys another stretch", async () => {
    let n = 0;
    const h = harness({ maxActiveHours: 24 }, working((turn, hh) => {
      n += 1;
      // Its first turn takes it past the cap.
      if (n === 1) hh.store.update("s1", (r) => { r.activeMs = 25 * HOUR; });
      if (turn.prompt.includes("keep going")) void hh.service.reply(turn.key, "on it");
      if (n === 3) hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    // The continue after that first turn is not run.
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.store.get(t.id)?.waitingReason).toContain("maxActiveHours");
    expect(noticeNotes(h)).toHaveLength(1);
    expect(noticeNotes(h)[0]).toContain("24 hours");

    // The owner says go on: that turn runs, and so does the continue after it.
    expect(h.service.ownerMessage("dm:owner", t.id, "keep going").ok).toBe(true);
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.turns[1].prompt).toContain("keep going");
    expect(h.turns[2].prompt).toContain('type="subsession-continue"');
    expect(h.store.get(t.id)?.status).toBe("finished");
    expect(noticeNotes(h)).toHaveLength(1);
    expect(h.notices).toEqual([]);
  });
  it("the main session's own note lifts the cap pause too, and buys the same stretch", async () => {
    let n = 0;
    const h = harness({ maxActiveHours: 24 }, working((turn, hh) => {
      n += 1;
      if (n === 1) hh.store.update("s1", (r) => { r.activeMs = 25 * HOUR; });
      if (n === 3) hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "active_hours_cap" } });
    expect(h.service.relay(t.id, "the owner says go on")).toMatchObject({ ok: true, released: { kind: "active_hours_cap" } });
    await flush();
    // Its turn runs and so does the continue after it: the cap counts from the release.
    expect(h.turns).toHaveLength(3);
    expect(h.turns[1].prompt).toContain("the owner says go on");
    expect(h.turns[1].prompt).toContain("lifted your pause");
    expect(h.store.get(t.id)?.status).toBe("finished");
    expect(noticeNotes(h)).toHaveLength(1);
    expect(h.notices).toEqual([]);
  });
  it("is off at 0", async () => {
    let n = 0;
    const h = harness({ maxActiveHours: 0 }, working((turn, hh) => {
      n += 1;
      if (n === 1) hh.store.update("s1", (r) => { r.activeMs = 1000 * HOUR; });
      if (n === 2) hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.store.get("s1")?.status).toBe("finished");
  });
});

describe("SubsessionService: the quota gate", () => {
  it("pauses a task's own turn at 85% of the 5-hour window, and tells the owner once", async () => {
    const h = harness({}, working());
    h.quota = 85;
    h.service.start();
    const t = spawn(h);
    await flush();
    // Not even its first turn runs.
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.store.get(t.id)?.waitingReason).toContain("5-hour quota window is at 85%");
    expect(noticeNotes(h)).toEqual([expect.stringContaining("85%")]);
    expect(noticeNotes(h)[0]).toContain("5-hour");
    expect(h.notices).toEqual([]);
  });
  it("pauses on the weekly window (an account with no 5-hour one) and says which window it was", async () => {
    const h = harness({}, working());
    h.quota = { window: "weekly", percent: 85.4 };
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.store.get(t.id)?.waitingReason).toContain("weekly (all models) quota window is at 85%");
    expect(noticeNotes(h)).toEqual([expect.stringContaining("85%")]);
    expect(noticeNotes(h)[0]).toContain("this week's usage");
    expect(noticeNotes(h)[0]).not.toContain("5-hour");
    expect(h.notices).toEqual([]);
  });
  it("the main session's own note lifts a quota pause, and the task keeps going with the window still high", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => { n += 1; if (n === 3) hh.service.finish(turn.key, "done"); }));
    h.quota = { window: "weekly", percent: 90 };
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "quota" } });
    // The owner told the main session "go on"; it passes that on in its own words.
    const out = h.service.relay(t.id, "继续");
    expect(out).toMatchObject({ ok: true, changed: true, released: { kind: "quota" } });
    expect(out.released?.reason).toContain("weekly (all models) quota window is at 90%");
    expect(out.held).toBeUndefined();
    await flush();
    // Not just one turn: the continues after it run too, with usage still over the threshold.
    expect(h.turns).toHaveLength(3);
    expect(h.turns[0].prompt).toContain("| 继续");
    expect(h.turns[0].prompt).toContain("The main session lifted your pause");
    expect(h.store.get(t.id)?.status).toBe("finished");
    expect(noticeNotes(h)).toHaveLength(1);
    // On the record: who let it go on, and it was the main session's note, never the owner's word.
    const record = h.store.get(t.id)!;
    expect(record.transitions.find((x) => x.event === "release")).toMatchObject({ from: "waiting", to: "queued", reason: expect.stringContaining("the main session lifted the pause") });
    expect(record.updates?.map((u) => [u.text, u.kind])).toEqual([["Pause lifted by the main session; it goes on.", "release"]]);
    expect(record.activeAtOwnerInputMs).toBeUndefined();
    // The go-ahead was for that work: it left with the finish.
    expect(record.quotaPass).toBeUndefined();
    expect(record.pausedBy).toBeUndefined();
    expect(h.notices).toEqual([]);
  });
  it("a lifted quota pause holds until that window resets; when the window fills again after it, the task pauses again", async () => {
    const h = harness({}, working());
    let clock = Date.now();
    h.service["deps"].now = () => clock;
    const resetsAt = clock + 3_600_000;
    h.quota = { window: "five_hour", percent: 90, resetsAt };
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(t.id)?.pausedBy).toEqual({ kind: "quota", resetsAt });
    let n = 0;
    h.onTurn = working(() => {
      n += 1;
      // The window reset and filled again (nobody saw it empty: the pass is a time, not a reading).
      if (n === 3) { clock = resetsAt + 1; h.quota = { window: "five_hour", percent: 95, resetsAt: clock + 3_600_000 }; }
    });
    expect(h.service.relay(t.id, "go on")).toMatchObject({ ok: true, released: { kind: "quota" } });
    expect(h.store.get(t.id)?.quotaPass).toEqual({ until: resetsAt });
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "quota" } });
    expect(noticeNotes(h)).toHaveLength(2);
    expect(h.notices).toEqual([]);
  });
  it("one go-ahead covers usage on either window until the pausing window resets; with no reset time known it lasts an hour", async () => {
    const h = harness({}, working());
    let clock = Date.now();
    h.service["deps"].now = () => clock;
    h.quota = 90; // a reading with no reset time
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.pausedBy).toEqual({ kind: "quota" });
    // The go-ahead comes two hours later: its hour counts from then, not from the pause.
    clock += 2 * QUOTA_PASS_FALLBACK_MS;
    let n = 0;
    h.onTurn = working(() => {
      n += 1;
      // The week becomes the fuller window: still the same go-ahead.
      if (n === 1) h.quota = { window: "weekly", percent: 92, resetsAt: clock + 86_400_000 };
      if (n === 3) clock += QUOTA_PASS_FALLBACK_MS;
    });
    expect(h.service.relay(t.id, "go on")).toMatchObject({ ok: true, released: { kind: "quota" } });
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.store.get(t.id)?.waitingReason).toContain("weekly (all models) quota window is at 92%");
  });

  it("a lifted pause goes through the scheduler: with no slot free it waits queued, its note with it", async () => {
    const h = harness({ maxRunning: 1 }, working());
    h.quota = 90;
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.pausedBy).toMatchObject({ kind: "quota" });
    // Another task takes the only slot (its turn started while usage read low).
    h.onTurn = () => new Promise(() => {});
    h.quota = 10;
    const other = spawn(h);
    await flush();
    expect(h.store.get(other.id)?.status).toBe("active");
    h.quota = 90;
    const out = h.service.relay(t.id, "go on");
    expect(out).toMatchObject({ ok: true, released: { kind: "quota" } });
    expect(out.record?.status).toBe("queued");
    expect(h.store.get(t.id)).toMatchObject({ status: "queued", quotaPass: { until: expect.any(Number) } });
    expect(h.store.get(t.id)!.pendingInput.at(-1)).toMatchObject({ from: "main", words: "go on" });
  });

  it("words of the owner's that a pause kept do not carry a main-session release past the gate", async () => {
    const h = harness({}, working());
    const { id, sessionKey } = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.registry.add(sessionKey); h.sdk.add(sessionKey);
    h.store.transition(id, "start");
    // Its turns kept failing on a message of the owner's: paused, the message kept.
    h.store.update(id, (r) => { r.startDelivered = true; appendInput(r, "the owner's old message", { from: "owner", words: "the owner's old message" }); });
    h.store.transition(id, "stuck", { reason: "its turns keep failing", patch: (r) => { r.heldThrough = 1; r.pausedBy = { kind: "turns_failing" }; } });
    h.quota = 90;
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(0);
    // The main session lifts the failing-turns pause. Usage is high, and nobody lifted that: it pauses for quota.
    expect(h.service.relay(id, "try again")).toMatchObject({ ok: true, released: { kind: "turns_failing" } });
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "quota" } });
    // Lifted too, it runs, and the owner's old message goes with it.
    expect(h.service.relay(id, "go on")).toMatchObject({ ok: true, released: { kind: "quota" } });
    await flush();
    expect(h.turns.length).toBeGreaterThan(0);
    expect(h.turns[0].prompt).toContain("the owner's old message");
  });

  it("lifting a no-progress pause starts the count afresh", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "no_progress" } });
    const before = h.turns.length;
    expect(h.service.relay(t.id, "try the other approach")).toMatchObject({ ok: true, released: { kind: "no_progress" } });
    await flush();
    // Not paused again after one quiet turn: as many as it took the first time.
    expect(h.turns.length - before).toBe(before);
    expect(h.store.get(t.id)?.pausedBy).toEqual({ kind: "no_progress" });
    expect(noticeNotes(h)).toHaveLength(2);
    expect(h.notices).toEqual([]);
  });
  it("the main session's note answers the task's question: the task goes on at once, past the slot cap, and the question's note is taken back", async () => {
    const h = harness({ maxRunning: 1 }, working((turn, hh) => {
      if (turn.key === "task:s2") return new Promise(() => {}); // s2 keeps the one slot
      if (turn.prompt.includes("Yes, merge it")) hh.service.finish(turn.key, "done");
      else void hh.service.ask(turn.key, "Merge now?");
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", askViaMain: { text: "Merge now?" } });
    expect(h.notes.get("dm:owner")?.some((x) => x.includes("Merge now?"))).toBe(true);
    spawn(h, "busy");
    await flush();
    expect(h.store.list().filter((x) => x.status === "active")).toHaveLength(1);
    const turns = h.turns.length;
    const out = h.service.relay(t.id, "Yes, merge it");
    expect(out).toMatchObject({ ok: true, changed: true });
    expect(out.held).toBeUndefined();
    expect(out.released).toBeUndefined();
    await flush();
    expect(h.turns.length).toBeGreaterThan(turns);
    const answer = h.turns.find((x) => x.prompt.includes("Yes, merge it"))!;
    expect(answer.key).toBe(t.sessionKey);
    expect(answer.prompt).toContain("The main session answers your question");
    expect(answer.prompt).toContain("Merge now?");
    expect(h.store.get(t.id)?.status).toBe("finished");
    expect(h.notes.get("dm:owner")?.some((x) => x.includes("Merge now?")) ?? false).toBe(false);
  });

  it("a stop the owner made is lifted by the main session's note like the harness's pauses; a spend cap, a self-restart and a wait that recorded nothing are not", async () => {
    const lifted = harness({}, working());
    lifted.quota = 90;
    lifted.service.start();
    const s = spawn(lifted);
    await flush();
    lifted.store.update(s.id, (r) => { r.pausedBy = { kind: "stopped_by_owner" }; });
    expect(lifted.service.relay(s.id, "go on")).toMatchObject({ ok: true, released: { kind: "stopped_by_owner" } });
    lifted.service.stop();
    for (const mark of [{ kind: "budget" as const }, undefined]) {
      const h = harness({}, working());
      h.quota = 90;
      h.service.start();
      const t = spawn(h);
      await flush();
      h.store.update(t.id, (r) => { if (mark) r.pausedBy = mark; else delete r.pausedBy; });
      expect(h.service.relay(t.id, "go on")).toMatchObject({ ok: true, changed: false, held: true });
      await flush();
      expect(h.turns).toHaveLength(0);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
      h.service.stop();
    }
  });

  it("decides on the reading taken just before the turn (freshenQuota is awaited first)", async () => {
    const h = harness({}, working());
    // The file is stale (nothing known); the fresh read finds the week at 90%.
    h.service["deps"].freshenQuota = async () => {
      await new Promise((r) => setTimeout(r, 5));
      h.quota = { window: "weekly", percent: 90 };
    };
    h.service.start();
    const t = spawn(h);
    await new Promise((r) => setTimeout(r, 30));
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(t.id)?.waitingReason).toContain("weekly (all models) quota window is at 90%");
  });

  it("runs below the threshold on either window, and the threshold is subsessions.quotaPauseAtPct", async () => {
    const below = harness({}, working((turn, hh) => hh.service.finish(turn.key, "done")));
    below.quota = { window: "weekly", percent: 84.9 };
    below.service.start();
    spawn(below);
    await flush();
    expect(below.turns).toHaveLength(1);
    expect(below.store.get("s1")?.status).toBe("finished");
    below.service.stop();

    const strict = harness({ quotaPauseAtPct: 60 }, working());
    strict.quota = { window: "weekly", percent: 60 };
    strict.service.start();
    const t = spawn(strict);
    await flush();
    expect(strict.turns).toHaveLength(0);
    expect(strict.store.get(t.id)?.waitingReason).toContain("pauses at 60%");
  });

  it("lets the owner's own word through, and runs below the threshold", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (turn.prompt.includes("go anyway")) void hh.service.reply(turn.key, "going");
      if (n === 2) hh.service.finish(turn.key, "done");
    }));
    h.quota = 95;
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(0);
    // The owner's word runs (it carries the start too), and so does the
    // continue after it: their go-ahead is not used up by one turn.
    expect(h.service.ownerMessage("dm:owner", t.id, "go anyway").ok).toBe(true);
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[0].prompt).toContain("go anyway");
    expect(h.turns[0].prompt).toContain('type="subsession-start"');
    expect(h.turns[1].prompt).toContain('type="subsession-continue"');
    expect(h.store.get(t.id)?.status).toBe("finished");
    expect(noticeNotes(h)).toHaveLength(1);
    expect(h.notices).toEqual([]);
  });
  it("a pause that cannot be written runs no turn and does not spin; the retry timer pauses it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working());
      h.quota = 90;
      const real = h.store.transition.bind(h.store);
      let failures = 1;
      vi.spyOn(h.store, "transition").mockImplementation((id, event, opts) => {
        if (event === "stuck" && failures > 0) { failures -= 1; throw new Error("disk full"); }
        return real(id, event, opts);
      });
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.turns).toHaveLength(0);
      expect(h.store.get(t.id)?.status).toBe("active");
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(h.turns).toHaveLength(0);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails open when the quota samples cannot be read", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "done")));
    h.quota = "throw";
    h.service.start();
    spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get("s1")?.status).toBe("finished");
  });
});

describe("SubsessionService: a usage pause goes on by itself at its window's reset", () => {
  function clocked(h: Harness, start = Date.now()): { set: (t: number) => void; now: () => number } {
    let clock = start;
    h.service["deps"].now = () => clock;
    return { set: (t) => { clock = t; }, now: () => clock };
  }

  it("releases the pause a minute after the reset; the gate reads usage again before the turn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const clock = clocked(h);
      const resetsAt = clock.now() + 3_600_000;
      h.quota = { window: "five_hour", percent: 90, resetsAt };
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.turns).toHaveLength(0);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "quota", resetsAt } });
      // The owner is told it goes on by itself.
      expect(noticeNotes(h)).toHaveLength(1);
      expect(noticeNotes(h)[0]).toContain("goes on by itself");
      // Not before the reset.
      vi.advanceTimersByTime(3_600_000);
      await flush();
      expect(h.store.get(t.id)?.status).toBe("waiting");
      clock.set(resetsAt + 60_000);
      h.quota = { window: "five_hour", percent: 5, resetsAt: resetsAt + 5 * 3_600_000 };
      vi.advanceTimersByTime(60_000);
      await flush();
      const record = h.store.get(t.id)!;
      expect(record.status).toBe("finished");
      expect(h.turns).toHaveLength(1);
      expect(h.turns[0].prompt).toContain("The usage window that paused you has reset");
      expect(record.transitions.find((x) => x.event === "release")).toMatchObject({ from: "waiting", to: "queued", reason: expect.stringContaining("its usage window reset") });
      expect(record.updates?.map((u) => [u.text, u.kind])).toEqual([["The usage window that paused it reset; it goes on.", "release"]]);
      // No go-ahead: the gate was not told to look away.
      expect(record.quotaPass).toBeUndefined();
      expect(h.notices).toEqual([]);
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a window still full after its reset pauses the task again (one more notice)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working());
      const clock = clocked(h);
      const resetsAt = clock.now() + 60_000;
      h.quota = { window: "five_hour", percent: 90, resetsAt };
      h.service.start();
      const t = spawn(h);
      await flush();
      clock.set(resetsAt + 60_000);
      const next = resetsAt + 5 * 3_600_000;
      h.quota = { window: "five_hour", percent: 95, resetsAt: next };
      vi.advanceTimersByTime(120_000);
      await flush();
      expect(h.turns).toHaveLength(0);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", pausedBy: { kind: "quota", resetsAt: next } });
      expect(noticeNotes(h)).toHaveLength(2);
      expect(h.notices).toEqual([]);
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again by a timer when the table cannot be read at the reset", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const clock = clocked(h);
      const resetsAt = clock.now() + 3_600_000;
      h.quota = { window: "five_hour", percent: 90, resetsAt };
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.store.get(t.id)?.pausedBy).toMatchObject({ kind: "quota", resetsAt });
      const realGet = h.store.get.bind(h.store);
      let fail = true;
      h.store.get = ((...args: Parameters<typeof realGet>) => {
        if (fail) { fail = false; throw new Error("disk busy"); }
        return realGet(...args);
      }) as typeof realGet;
      clock.set(resetsAt + 60_000);
      h.quota = { window: "five_hour", percent: 5, resetsAt: resetsAt + 5 * 3_600_000 };
      vi.advanceTimersByTime(3_660_000);
      await flush();
      expect(fail).toBe(false);
      // Not at once, and not lost: the retry timer releases it.
      expect(h.store.get(t.id)?.status).toBe("waiting");
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(h.store.get(t.id)?.status).toBe("finished");
      expect(h.turns).toHaveLength(1);
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pause whose timer could not be set at start (table unreadable) is picked up by the periodic check", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const h = harness({}, working());
      const clock = clocked(h);
      const resetsAt = clock.now() + 3_600_000;
      h.quota = { window: "five_hour", percent: 90, resetsAt };
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.store.get(t.id)?.pausedBy).toMatchObject({ kind: "quota", resetsAt });
      h.service.stop();

      const h2 = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const clock2 = clocked(h2, clock.now());
      h2.quota = 5;
      h2.service.recoverAtStartup();
      // Every table scan in start() fails; recovery itself was done before.
      const realList = h2.store.list.bind(h2.store);
      let fail = true;
      h2.store.list = (() => { if (fail) throw new Error("disk busy"); return realList(); }) as typeof realList;
      h2.service.start();
      fail = false;
      await flush();
      clock2.set(resetsAt + 60_000);
      vi.advanceTimersByTime(EXTERNAL_WAIT_CHECK_MS + 3_660_000);
      await flush();
      expect(h2.store.get(t.id)?.status).toBe("finished");
      h2.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a full input queue does not keep the pause: the task goes on with what it holds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const clock = clocked(h);
      const resetsAt = clock.now() + 3_600_000;
      h.quota = { window: "five_hour", percent: 90, resetsAt };
      h.service.start();
      const t = spawn(h);
      await flush();
      h.store.update(t.id, (r) => { while (r.pendingInput.length < PENDING_INPUT_MAX) appendInput(r, `note ${r.pendingInput.length}`, HARNESS); });
      clock.set(resetsAt + 60_000);
      h.quota = { window: "five_hour", percent: 5, resetsAt: resetsAt + 5 * 3_600_000 };
      vi.advanceTimersByTime(3_660_000);
      await flush();
      const record = h.store.get(t.id)!;
      expect(record.transitions.find((x) => x.event === "release")).toMatchObject({ from: "waiting", to: "queued" });
      expect(h.turns.length).toBeGreaterThan(0);
      expect(h.turns[0].prompt).not.toContain("The usage window that paused you has reset");
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("with no reset time known it waits for a word, as before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working());
      clocked(h);
      h.quota = 90;
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(noticeNotes(h)).toHaveLength(1);
      expect(noticeNotes(h)[0]).not.toContain("goes on by itself");
      vi.advanceTimersByTime(7 * 24 * 3_600_000);
      await flush();
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "quota" } });
      expect(h.turns).toHaveLength(0);
      expect(h.notices).toEqual([]);
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves alone a task the main session released, or one cancelled, before the reset", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const clock = clocked(h);
      const resetsAt = clock.now() + 3_600_000;
      h.quota = { window: "five_hour", percent: 90, resetsAt };
      h.service.start();
      const a = spawn(h, "released");
      const b = spawn(h, "cancelled");
      await flush();
      expect(h.store.get(a.id)?.pausedBy).toMatchObject({ kind: "quota" });
      expect(h.store.get(b.id)?.pausedBy).toMatchObject({ kind: "quota" });
      expect(h.service.relay(a.id, "go on")).toMatchObject({ ok: true, released: { kind: "quota" } });
      await h.service.cancel(b.id, "no longer needed");
      await flush();
      expect(h.store.get(a.id)?.status).toBe("finished");
      const before = [h.store.get(a.id)!.transitions.length, h.store.get(b.id)!.transitions.length];
      clock.set(resetsAt + 60_000);
      vi.advanceTimersByTime(3_660_000);
      await flush();
      expect([h.store.get(a.id)!.transitions.length, h.store.get(b.id)!.transitions.length]).toEqual(before);
      expect(h.store.get(b.id)?.status).toBe("cancelled");
      expect(h.turns).toHaveLength(1);
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pause made before a restart still goes on at its reset", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working());
      const clock = clocked(h);
      const resetsAt = clock.now() + 3_600_000;
      h.quota = { window: "five_hour", percent: 90, resetsAt };
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.store.get(t.id)?.pausedBy).toMatchObject({ kind: "quota", resetsAt });
      h.service.stop();

      const h2 = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const clock2 = clocked(h2, clock.now());
      h2.quota = 5;
      h2.service.start();
      await flush();
      expect(h2.store.get(t.id)?.status).toBe("waiting");
      clock2.set(resetsAt + 60_000);
      vi.advanceTimersByTime(3_660_000);
      await flush();
      expect(h2.store.get(t.id)?.status).toBe("finished");
      expect(h2.turns).toHaveLength(1);
      h2.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
