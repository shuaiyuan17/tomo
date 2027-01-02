import { readTableFile, writeTableFile } from "./helpers/subsession-table.js";
import { describe, expect, it, vi } from "vitest";
import { flush } from "./helpers/subsession-harness.js";
import { REGISTRY_RECHECK_MS } from "../src/agent/subsessions/service.js";
import { FINISHED_KEEP_MS } from "../src/agent/subsessions/table-upkeep.js";
import { MAX_FINISH_REFUSALS } from "../src/agent/subsessions/finish-gate.js";
import { SETTLE_RETRY_MS } from "../src/agent/subsessions/turn-plan.js";
import { validateTaskModel } from "../src/agent/subsessions/spawn-admission.js";
import { DONE_STEPS_KEEP, PAST_REPORT_MAX, PLAN_MAX_STEPS, PLAN_STEP_MAX, UPDATES_KEEP, appendInput, HARNESS } from "../src/agent/subsessions/types.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import type { TaskRuntimes } from "../src/agent/subsessions/task-runtime.js";
import { subsessionDetail } from "../src/web/subsessions-view.js";
import { harness, messageNotes, noticeNotes, path, spawn, useTempTable, working, type Harness, isNoticeNote } from "./helpers/subsessions-service-harness.js";

useTempTable();

describe("SubsessionService", () => {
  it("starts a spawned task with its brief and the owner's words, and finishes it", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "Done: PR #1")));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0].prompt).toContain('<tomo-event type="subsession-start" name="s1"');
    expect(h.turns[0].prompt).toContain("> please fix it");
    const done = h.store.get(t.id)!;
    expect(done).toMatchObject({ status: "finished", report: "Done: PR #1", reportDelivered: true, startDelivered: true });
    const note = h.notes.get("dm:owner")!.find((n) => n.includes('type="subsession-report" name="s1#1"'));
    expect(note).toContain("Done: PR #1");
    expect(h.messageWakes).toEqual(["dm:owner"]);
  });

  it("keeps nothing in memory about a task once no turn of it runs or is owed", async () => {
    const h = harness({}, (turn, hh) => {
      if (turn.key === "task:s1") hh.service.finish(turn.key, "Done");
      return { ok: true };
    });
    const runtimes = (h.service as unknown as { runtimes: TaskRuntimes }).runtimes;
    h.service.start();
    const finished = spawn(h, "Finish at once");
    const paused = spawn(h, "Make no progress");
    await flush();
    expect(h.store.get(finished.id)?.status).toBe("finished");
    expect(h.store.get(paused.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect([runtimes.peek(finished.id), runtimes.peek(paused.id)]).toEqual([undefined, undefined]);
  });

  it("names the one task whose unread report waits for the owner, for the push", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "Done", turn.key === "task:s1" ? undefined : "Pick an album")));
    h.service.start();
    spawn(h, "Nothing to do");
    await flush();
    expect(h.service.waitingReport("dm:owner")).toBeUndefined();
    spawn(h, "Sort the photos");
    await flush();
    expect(h.service.waitingReport("dm:owner")).toMatchObject({ id: "s2", title: "Sort the photos" });
    h.notes.set("dm:owner", []);
    expect(h.service.waitingReport("dm:owner")).toBeUndefined();
    spawn(h, "Two");
    spawn(h, "Three");
    await flush();
    expect(h.service.waitingReport("dm:owner")).toBeUndefined();
  });

  it("counts a turn's tool calls with one read of the task table, and none for an unknown task", async () => {
    let reads = -1;
    const h = harness({}, (turn, hh) => {
      const read = vi.spyOn(hh.store, "read");
      for (let i = 0; i < 5; i++) hh.service.noteToolUse(turn.key);
      reads = read.mock.calls.length;
      read.mockRestore();
      hh.service.finish(turn.key, "ok");
      return { ok: true };
    });
    h.service.start();
    spawn(h);
    await flush();
    expect(reads).toBe(1);
    h.service.noteToolUse("task:s99");
    expect(h.service["runtimes"].peek("s99")?.tally).toBeUndefined();
  });

  it("runs at most maxRunning tasks; the rest wait queued until a slot frees", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = harness({ maxRunning: 1 }, async (turn, hh) => {
      if (turn.key === "task:s1") await gate;
      hh.service.noteToolUse(turn.key);
      hh.service.finish(turn.key, "ok");
      return { ok: true };
    });
    h.service.start();
    spawn(h, "one");
    spawn(h, "two");
    await flush();
    expect(h.store.get("s2")?.status).toBe("queued");
    expect(h.turns.map((t) => t.key)).toEqual(["task:s1"]);
    release();
    await flush();
    expect(h.store.get("s2")?.status).toBe("finished");
  });

  it("refuses to spawn beyond maxOpen and refuses Haiku", () => {
    const h = harness({ maxOpen: 1, maxRunning: 0 + 1 }, () => new Promise(() => {}));
    h.service.start();
    spawn(h);
    const second = h.service.spawn("dm:owner", { title: "x", brief: "y" });
    expect(second.ok).toBe(false);
    expect(validateTaskModel("haiku")).toMatch(/Haiku/);
    expect(validateTaskModel("claude-haiku-4-5")).toMatch(/Haiku/);
    expect(validateTaskModel("sonnet")).toBeNull();
    expect(validateTaskModel("gpt-5")).toMatch(/unknown/);
  });

  it("auto-continues, and pauses for the owner after three turns with no progress", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.turns[1].prompt).toContain('type="subsession-continue"');
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    // The pause is handed to the owning session as one pinned notice with a wake; nothing to the chat.
    expect(noticeNotes(h)).toHaveLength(1);
    expect(noticeNotes(h)[0]).toContain("(kind: no_progress)");
    expect(h.disk.get("dm:owner")?.filter(isNoticeNote)).toHaveLength(1);
    expect(h.messageWakes).toContain("dm:owner");
    expect(h.notices).toEqual([]);
  });

  it("counts a quiet turn from the streak in the write transaction", async () => {
    const h = harness();
    h.onCronCount = () => {
      if (h.turns.length !== 1) return;
      h.onCronCount = undefined;
      h.store.update("s1", (r) => { r.turnsWithoutProgress = 2; });
    };
    h.service.start();
    const task = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(task.id)).toMatchObject({ turnsWithoutProgress: 3, pausedBy: { kind: "no_progress" } });
  });

  it("waits on its cron check-back, and the check-back goes through the scheduler", async () => {
    let calls = 0;
    const h = harness({}, working((turn, hh) => {
      calls += 1;
      if (calls === 1) hh.cron.set(turn.key, 1);
      else hh.service.finish(turn.key, "CI green");
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    h.cron.delete(t.sessionKey);
    expect(h.service.onCronFire(t.sessionKey, "check CI")).toBe(true);
    await flush();
    expect(h.turns[1].prompt).toContain("check CI");
    const log = h.store.get(t.id)!.transitions.map((x) => `${x.event}:${x.to}`);
    expect(log).toEqual(["spawn:queued", "start:active", "wait_external:waiting", "cron_wake:queued", "start:active", "finish:finished"]);
  });

  it("keeps a cron fire on a task waiting for the owner for its next wake, and removes jobs of an ended task", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.waitingOn).toBe("owner");
    const before = h.turns.length;
    // Handled (not an error the scheduler retries and then disables), and no turn of its own.
    expect(h.service.onCronFire(t.sessionKey, '<tomo-event type="cron" name="ci" ts="1">check CI</tomo-event>')).toBe(true);
    // The same job firing again adds nothing.
    expect(h.service.onCronFire(t.sessionKey, '<tomo-event type="cron" name="ci" ts="2">check CI</tomo-event>')).toBe(true);
    await flush();
    expect(h.turns).toHaveLength(before);
    const waiting = h.store.get(t.id)!;
    expect(waiting.status).toBe("waiting");
    expect(waiting.pendingInput).toHaveLength(1);
    // Held for the owner's wake: a restart does not take it for a cut-short turn.
    expect(waiting.heldThrough).toBe(waiting.pendingInput[0].seq);
    const again = harness();
    again.registry.add(t.sessionKey); again.sdk.add(t.sessionKey);
    again.service.start();
    await flush();
    expect(again.store.get(t.id)?.status).toBe("waiting");
    expect(again.turns).toHaveLength(0);
    again.service.stop();
    // The owner's message wakes it, and that turn sees the check-back.
    expect(h.service.ownerMessage("dm:owner", t.id, "go on", { messageId: "m1" }).ok).toBe(true);
    await flush();
    expect(h.turns[before].prompt).toContain("check CI");
    expect(h.turns[before].prompt).toContain("go on");
    await h.service.cancel(t.id, "no");
    h.cron.set(t.sessionKey, 1);
    expect(h.service.onCronFire(t.sessionKey, "check")).toBe(false);
    expect(h.cron.has(t.sessionKey)).toBe(false);
  });

  it("holds a message to a queued task and delivers it with the first turn", async () => {
    const h = harness({ maxRunning: 1 }, () => new Promise(() => {}));
    h.service.start();
    spawn(h, "busy");
    const t = spawn(h, "later");
    expect(h.service.relay(t.id, "use the staging db").ok).toBe(true);
    expect(h.store.get(t.id)?.status).toBe("queued");
    expect(h.store.get(t.id)?.pendingInput).toHaveLength(1);
    await flush();
    expect(h.turns.map((x) => x.key)).toEqual(["task:s1"]);
    // Free the slot by cancelling the first: the second starts with the message.
    await h.service.cancel("s1", "test");
    await flush();
    const first = h.turns.find((x) => x.key === t.sessionKey)!;
    expect(first.prompt).toContain('type="subsession-start"');
    expect(first.prompt).toContain("use the staging db");
    // Still on the record, unmarked, until that turn's result is written.
    expect(h.store.get(t.id)).toMatchObject({ seenThrough: 0, pendingInput: [{ seq: 1 }] });
  });

  it("the owner's message to a task a note already queued starts it past the slot cap", async () => {
    const h = harness({ maxRunning: 1 }, (turn, hh) => {
      if (turn.key === "task:s2") return new Promise(() => {}); // s2 keeps the one slot
      hh.service.noteToolUse(turn.key);
      return { ok: true };
    });
    h.service.start();
    const waiter = spawn(h, "waits on a check-back");
    h.cron.set(waiter.sessionKey, 1);
    await flush();
    expect(h.store.get(waiter.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    spawn(h, "busy");
    await flush();
    // The main session's note queues it behind the busy slot...
    h.service.relay(waiter.id, "any news?");
    await flush();
    expect(h.store.get(waiter.id)?.status).toBe("queued");
    const turns = h.turns.length;
    // ...but the owner's own words never wait for a slot.
    expect(h.service.ownerMessage("dm:owner", waiter.id, "check now please").ok).toBe(true);
    await flush();
    expect(h.turns.length).toBeGreaterThan(turns);
    expect(h.turns.at(-1)?.prompt).toContain("check now please");
    expect(h.turns.at(-1)?.prompt).toContain("any news?");
  });

  it("an owner's message whose start failed is started past the slot cap by the scheduler's next run", async () => {
    const h = harness({ maxRunning: 1 }, (turn, hh) => {
      if (turn.key === "task:s2") return new Promise(() => {}); // s2 keeps the one slot
      hh.service.noteToolUse(turn.key);
      return { ok: true };
    });
    h.service.start();
    const waiter = spawn(h, "waits on a check-back");
    h.cron.set(waiter.sessionKey, 1);
    await flush();
    spawn(h, "busy");
    await flush();
    h.service.relay(waiter.id, "any news?");
    await flush();
    expect(h.store.get(waiter.id)?.status).toBe("queued");
    const svc = h.service;
    const real = svc.startTask.bind(h.service);
    const spy = vi.spyOn(svc, "startTask").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(h.service.ownerMessage("dm:owner", waiter.id, "check now please").ok).toBe(true);
    await flush();
    expect(h.store.get(waiter.id)?.status).toBe("queued");
    spy.mockImplementation(real);
    const turns = h.turns.length;
    svc.schedule();
    await flush();
    expect(h.turns.length).toBeGreaterThan(turns);
    expect(h.turns.at(-1)?.prompt).toContain("check now please");
  });

  it("the main session's own note queues a task waiting on something external for a slot, like a check-back", async () => {
    const h = harness({ maxRunning: 1 }, (turn, hh) => {
      if (turn.key === "task:s2") return new Promise(() => {}); // s2 keeps the one slot
      hh.service.noteToolUse(turn.key);
      return { ok: true };
    });
    h.service.start();
    const waiter = spawn(h, "waits on a check-back");
    h.cron.set(waiter.sessionKey, 1);
    await flush();
    expect(h.store.get(waiter.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    spawn(h, "busy");
    await flush();
    expect(h.store.list().filter((x) => x.status === "active")).toHaveLength(1);
    const turns = h.turns.length;
    // Autonomous work: it waits for a slot like a cron check-back.
    expect(h.service.relay(waiter.id, "any news?")).toMatchObject({ ok: true, changed: true });
    await flush();
    expect(h.store.get(waiter.id)?.status).toBe("queued");
    expect(h.store.list().filter((x) => x.status === "active")).toHaveLength(1);
    expect(h.turns).toHaveLength(turns);
    // The slot frees: it runs, with the note.
    await h.service.cancel("s2", "test");
    await flush();
    expect(h.turns.at(-1)?.key).toBe(waiter.sessionKey);
    expect(h.turns.at(-1)?.prompt).toContain("any news?");
  });

  it("the main session's own note to a finished task waits for a slot; the owner's words do not", async () => {
    let hold = true;
    const h = harness({ maxRunning: 1 }, (turn, hh) => {
      if (turn.key === "task:s2" && hold) return new Promise(() => {}); // s2 keeps the one slot
      hh.service.noteToolUse(turn.key);
      if (hh.store.byKey(turn.key)?.status === "active") hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const done = spawn(h, "finishes");
    await flush();
    expect(h.store.get(done.id)?.status).toBe("finished");
    spawn(h, "busy");
    await flush();
    const turns = h.turns.length;
    // Autonomous work on a finished task: no turn past the cap, and it stays finished.
    expect(h.service.relay(done.id, "one more thing?")).toMatchObject({ ok: true });
    await flush();
    expect(h.turns).toHaveLength(turns);
    expect(h.store.get(done.id)).toMatchObject({ status: "finished", pendingInput: [expect.objectContaining({ text: expect.stringContaining("one more thing?") })] });
    // The slot frees: it answers the note.
    await h.service.cancel("s2", "test");
    await flush();
    expect(h.turns.at(-1)?.key).toBe(done.sessionKey);
    expect(h.turns.at(-1)?.prompt).toContain("one more thing?");
    expect(h.store.get(done.id)).toMatchObject({ status: "finished", pendingInput: [] });
    // The owner's words to a finished task run at once, whatever the slots say.
    hold = true;
    spawn(h, "busy again");
    await flush();
    const before = h.turns.length;
    h.service.ownerMessage("dm:owner", done.id, "go");
    await flush();
    expect(h.turns.length).toBeGreaterThan(before);
    expect(h.turns[before]?.key).toBe(done.sessionKey);
  });

  it("the owner's words to a finished task run past the cap even with a compact planned first; held owner input does not let a note through", async () => {
    const h = harness({ maxRunning: 1 }, (turn, hh) => {
      if (turn.key === "task:s2") return new Promise(() => {}); // s2 keeps the one slot
      hh.service.noteToolUse(turn.key);
      if (hh.store.byKey(turn.key)?.status === "active") hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const done = spawn(h, "finishes");
    await flush();
    spawn(h, "busy");
    await flush();
    // Owner input held for their next message, then a note: still autonomous work.
    h.store.update(done.id, (r) => { appendInput(r, "old owner words", { from: "owner", words: "old owner words" }); r.heldThrough = r.pendingInput.at(-1)!.seq; });
    const turns = h.turns.length;
    h.service.relay(done.id, "a note");
    await flush();
    expect(h.turns).toHaveLength(turns);
    // The owner writes; a compact is planned ahead of their turn: it runs now.
    h.store.update(done.id, (r) => { r.compactPending = true; });
    h.service.ownerMessage("dm:owner", done.id, "go");
    await flush();
    expect(h.turns.length).toBeGreaterThan(turns);
    expect(h.turns.slice(turns).map((t) => t.key)).toEqual(expect.arrayContaining([done.sessionKey]));
  });

  it("a queued task whose start cannot be written when a slot frees is started at the recheck, with nothing escaping", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => { rejections.push(err); };
    process.on("unhandledRejection", onRejection);
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const h = harness({ maxRunning: 1 }, async (turn, hh) => {
        if (turn.key === "task:s1") await gate;
        hh.service.noteToolUse(turn.key);
        hh.service.finish(turn.key, "ok");
        return { ok: true };
      });
      h.service.start();
      spawn(h, "one");
      spawn(h, "two");
      await flush();
      expect(h.store.get("s2")?.status).toBe("queued");
      // The slot frees when s1's driver ends; that start's write fails once.
      const transition = h.store.transition.bind(h.store);
      let fail = 1;
      vi.spyOn(h.store, "transition").mockImplementation((id, event, opts) => {
        if (event === "start" && fail > 0) { fail -= 1; throw new Error("disk full"); }
        return transition(id, event, opts);
      });
      release();
      await flush();
      expect(fail).toBe(0);
      expect(h.store.get("s2")?.status).toBe("queued");
      expect(rejections).toEqual([]);
      vi.advanceTimersByTime(REGISTRY_RECHECK_MS);
      await flush();
      expect(h.store.get("s2")?.status).toBe("finished");
      h.service.stop();
    } finally {
      process.off("unhandledRejection", onRejection);
      vi.useRealTimers();
    }
  });

  it("a task that asks keeps its slot until that turn ends, so finishing and reopening in the same turn stays within maxRunning", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const activeAfterReopen: number[] = [];
    const h = harness({ maxRunning: 1 }, async (turn, hh) => {
      hh.service.noteToolUse(turn.key);
      if (turn.key !== "task:s1") { hh.service.finish(turn.key, "ok"); return { ok: true }; }
      if (hh.turns.filter((t) => t.key === "task:s1").length > 1) { hh.service.finish(turn.key, "done"); return { ok: true }; }
      // Asks, then goes on in the same turn: finishes and reopens itself.
      await hh.service.ask(turn.key, "which one?");
      await gate;
      hh.service.finish(turn.key, "done after all");
      hh.service.reopen(turn.key);
      activeAfterReopen.push(hh.store.list().filter((t) => t.status === "active").length);
      return { ok: true };
    });
    h.service.start();
    spawn(h, "one");
    spawn(h, "two");
    await flush();
    // s1 waits for the owner, but its turn still runs: s2 has no slot yet.
    expect(h.store.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.store.get("s2")?.status).toBe("queued");
    expect(h.turns.map((t) => t.key)).toEqual(["task:s1"]);
    release();
    await flush();
    expect(activeAfterReopen).toEqual([1]);
    // Both got their turns in the end.
    expect(h.store.get("s1")?.status).toBe("finished");
    expect(h.store.get("s2")?.status).toBe("finished");
    h.service.stop();
  });

  it("a driver that throws is tried again by the retry timer, never at once in a loop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness();
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.store.get(t.id)?.status).toBe("waiting");
      // Its conversation is gone and the table will not take the failure:
      // the driver throws before its turn, every time.
      h.sdk.delete(t.sessionKey);
      const real = h.store.transition.bind(h.store);
      let failWrites = 0;
      let writeFails = true;
      h.store.transition = ((...args: Parameters<typeof real>) => {
        if (args[1] === "fail" && writeFails && failWrites < 200) { failWrites += 1; throw new Error("disk full"); }
        return real(...args);
      }) as typeof real;
      h.service.ownerMessage("dm:owner", t.id, "go on");
      await flush();
      expect(failWrites).toBe(1);
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(failWrites).toBe(2);
      writeFails = false;
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(h.store.get(t.id)?.status).toBe("failed");
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the owner's message wakes a task waiting for their word, past the slot cap; a note alone is held", async () => {
    let n = 0;
    const h = harness({ maxRunning: 1 }, (turn, hh) => {
      n += 1;
      if (n > 3) { hh.service.noteToolUse(turn.key); hh.service.finish(turn.key, "ok"); }
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.waitingOn).toBe("owner");
    const turns = h.turns.length;
    // A wait for the owner that recorded neither a question nor why it
    // paused (an older record): the main session's note alone is not the
    // owner's word, so it does not move the task (fail closed).
    h.store.update(t.id, (r) => { delete r.pausedBy; });
    expect(h.service.relay(t.id, "keep going")).toMatchObject({ ok: true, changed: false, held: true });
    await flush();
    expect(h.turns).toHaveLength(turns);
    expect(h.store.get(t.id)?.waitingOn).toBe("owner");
    h.service.ownerMessage("dm:owner", t.id, "yes, go ahead");
    await flush();
    expect(h.turns.at(-1)?.prompt).toContain("go ahead");
    expect(h.turns.at(-1)?.prompt).toContain("keep going");
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("a note held for a task at its spend cap reaches it with the owner's own /s message", async () => {
    let n = 0;
    const h = harness({}, (turn, hh) => {
      n += 1;
      if (n > 3) { hh.service.noteToolUse(turn.key); hh.service.finish(turn.key, "ok"); }
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.waitingOn).toBe("owner");
    h.store.update(t.id, (r) => { r.pausedBy = { kind: "budget" }; });
    expect(h.service.relay(t.id, "the plan changed: use v2")).toMatchObject({ held: true });
    expect(h.service.ownerMessage("dm:owner", t.id, "go on").ok).toBe(true);
    await flush();
    expect(h.turns.at(-1)?.prompt).toContain("go on");
    expect(h.turns.at(-1)?.prompt).toContain("the plan changed: use v2");
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("cancel is idempotent and stops the session once", async () => {
    const h = harness({}, () => new Promise(() => {}));
    h.service.start();
    const t = spawn(h);
    h.cron.set(t.sessionKey, 2);
    expect(await h.service.cancel(t.id, "x")).toMatchObject({ ok: true, changed: true });
    expect(await h.service.cancel(t.id, "x")).toMatchObject({ ok: true, changed: false });
    expect(h.stopped).toEqual([t.sessionKey]);
    expect(h.cron.has(t.sessionKey)).toBe(false);
  });

  it("never compacts a task for size: that is the SDK's auto-compaction, whatever maxContextTokens says", async () => {
    const h = harness({ maxContextTokens: 100_000 }, working((turn, hh) => {
      hh.context.set(turn.key, { used: 900_000, estimated: false });
      if (h.turns.length > 1) hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns.some((x) => x.bare)).toBe(false);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", compactPending: false });
  });

  it("after the SDK compacts on its own, the next turn starts with the task record", async () => {
    const h = harness({}, (turn, hh) => {
      hh.service.noteToolUse(turn.key);
      if (h.turns.length === 1) {
        hh.service.noteAutoCompaction(turn.key, { before: 368_000, after: 40_000 });
      } else hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns[0].prompt).not.toContain('type="subsession-record"');
    expect(h.turns[1].prompt).toContain('type="subsession-record"');
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", postCompactReminder: false });
  });

  it("still reminds the task when noting the SDK's compaction could not be written", async () => {
    const h = harness({}, (turn, hh) => {
      hh.service.noteToolUse(turn.key);
      if (h.turns.length === 1) {
        const update = vi.spyOn(hh.store, "update").mockImplementationOnce(() => { throw new Error("disk full"); });
        hh.service.noteAutoCompaction(turn.key, { before: 368_000, after: 40_000 });
        update.mockRestore();
      } else hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)!.compactions).toBeUndefined();
    expect(h.turns[1].prompt).toContain('type="subsession-record"');
  });

  it("keeps the reminder owed through a failed turn when noting the compaction failed too, and puts it on the record", async () => {
    let onRecordAtTurn2: boolean | undefined;
    const h = harness({}, (turn, hh) => {
      hh.service.noteToolUse(turn.key);
      if (h.turns.length === 1) {
        const update = vi.spyOn(hh.store, "update").mockImplementationOnce(() => { throw new Error("disk full"); });
        hh.service.noteAutoCompaction(turn.key, { before: 368_000, after: 40_000 });
        update.mockRestore();
        return { ok: false };
      }
      // Written with the failed turn's result: a restart now would keep it.
      onRecordAtTurn2 ??= hh.store.get(turn.key.slice("task:".length))?.postCompactReminder;
      hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns.length).toBeGreaterThanOrEqual(2);
    expect(h.turns[1].prompt).toContain('type="subsession-record"');
    expect(onRecordAtTurn2).toBe(true);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", postCompactReminder: false });
  });

  it("carries the reminder into the next turn when a compaction between turns could not be written", async () => {
    const h = harness({}, working((turn, hh) => { if (h.turns.length > 1) hh.service.finish(turn.key, "done again"); else hh.service.finish(turn.key, "done"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("finished");
    // A background turn of the session compacts; the record write fails.
    const update = vi.spyOn(h.store, "update").mockImplementationOnce(() => { throw new Error("disk full"); });
    h.service.noteAutoCompaction(t.sessionKey, { before: 368_000, after: 40_000 });
    update.mockRestore();
    expect(h.store.get(t.id)?.postCompactReminder).toBe(false);
    h.service.relay(t.id, "one more thing");
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1].prompt).toContain('type="subsession-record"');
  });

  it("a turn that carried the record and was compacted again on its way keeps the next reminder owed", async () => {
    const h = harness({}, (turn, hh) => {
      hh.service.noteToolUse(turn.key);
      // Turns 1 and 2 are each compacted by the SDK in their middle.
      if (h.turns.length <= 2) {
        hh.service.noteAutoCompaction(turn.key, { before: 368_000, after: 40_000 });
      } else hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.turns[1].prompt).toContain('type="subsession-record"');
    expect(h.turns[2].prompt).toContain('type="subsession-record"');
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", postCompactReminder: false });
  });

  it("puts a turn's inputs back when shutdown cut it short", async () => {
    const h = harness({}, (turn) => (turn.prompt.includes("note this") ? { ok: false, shutdown: true } : new Promise(() => {})));
    h.service.start();
    const t = spawn(h);
    await flush();
    h.store.transition(t.id, "stuck");
    h.service.relay(t.id, "note this");
    await flush();
    expect(h.store.get(t.id)?.pendingInput.some((p) => p.text.includes("note this"))).toBe(true);
  });

  it("pauses after two failed turns in a row", async () => {
    const h = harness({}, () => ({ ok: false }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", failStreak: 2, startDelivered: false });
    // The start event was never delivered by a completed turn: the next one carries it again.
    h.onTurn = working((turn, hh) => hh.service.finish(turn.key, "ok"));
    h.service.ownerMessage("dm:owner", t.id, "try again");
    await flush();
    expect(h.turns[2].prompt).toContain('type="subsession-start"');
  });

  describe("a query timeout", () => {
    const timedOut = { ok: false, failure: { detail: "Query timed out after 10 minutes" } };

    it("with the conversation kept, the task resumes on it, and two timeouts in a row pause it (never failed)", async () => {
      let n = 0;
      const h = harness({}, (turn, hh) => {
        n += 1;
        if (n === 1) { hh.service.noteToolUse(turn.key); return { ok: true }; }
        return timedOut;
      });
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.turns).toHaveLength(3);
      const record = h.store.get(t.id)!;
      expect(record.status).not.toBe("failed");
      expect(record).toMatchObject({ status: "waiting", waitingOn: "owner", failStreak: 2, pausedBy: { kind: "turns_failing" } });
      expect(noticeNotes(h).some((n) => n.includes("could not be found"))).toBe(false);
      expect(noticeNotes(h).some((n) => n.includes("(kind: turns_failing)"))).toBe(true);
      expect(h.notices).toEqual([]);
    });
  });

  it("pauses on the first refused turn: a refusal is not tried again on the same conversation", async () => {
    const h = harness({}, () => ({ ok: false, failure: { refusal: "reasoning_extraction" } }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "turns_failing" } });
    expect(record.lastFailure).toMatchObject({ category: "reasoning_extraction", refused: true });
    expect(record.transitions.at(-1)?.reason).toContain("refused");
  });

  it("input that arrives during a refused turn is held with the pause, not sent on the refused conversation", async () => {
    let relayed = false;
    const h = harness({}, (turn, hh) => {
      if (!relayed) { relayed = true; hh.service.relay(hh.store.list()[0]!.id, "one more thing"); }
      return { ok: false, failure: { refusal: "reasoning_extraction" } };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "turns_failing" } });
    expect(record.pendingInput.some((i) => i.text.includes("one more thing"))).toBe(true);
    expect(record.heldThrough).toBe(record.pendingInput.at(-1)!.seq);
  });

  it("a refusal named only in the error text is not tried again either; an API error still gets its second turn", async () => {
    const refusedText = harness({}, () => ({ ok: false, failure: { detail: 'API Error: {"api_refusal_category":"reasoning_extraction"}' } }));
    refusedText.service.start();
    spawn(refusedText);
    await flush();
    expect(refusedText.turns).toHaveLength(1);

    const apiError = harness({}, () => ({ ok: false, failure: { errorKind: "server_error", detail: "boom" } }));
    apiError.service.start();
    const t = spawn(apiError);
    await flush();
    expect(apiError.turns).toHaveLength(2);
    expect(apiError.store.get(t.id)).toMatchObject({ status: "waiting", failStreak: 2 });
    expect(apiError.store.get(t.id)!.transitions.at(-1)?.reason).toBe("its turns keep failing");
  });

  it("holds a finished task's unanswered input after two failed turns, or at once when stopped, and says so", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("finished");
    h.onTurn = () => ({ ok: false });
    h.service.relay(t.id, "one more thing");
    await flush();
    expect(h.turns).toHaveLength(3);
    // Never deleted: held, and no further turn until the owner writes again.
    let record = h.store.get(t.id)!;
    expect(record).toMatchObject({ status: "finished", failStreak: 0, heldThrough: 1 });
    expect(record.pendingInput.map((i) => i.text).join()).toContain("one more thing");
    // One pinned notice carries both the news and the durable copy of what the task was sent.
    const handed = noticeNotes(h).filter((n) => n.includes("Couldn't answer the message it was sent") && n.includes("one more thing"));
    expect(handed).toHaveLength(1);
    expect(handed[0]).toContain("(kind: finished_unanswered)");
    expect(h.disk.get("dm:owner")?.filter((n) => isNoticeNote(n) && n.includes("one more thing"))).toHaveLength(1);
    expect(h.messageWakes).toContain("dm:owner"); // and the owning session is woken to deal with it
    expect(h.notices).toEqual([]);
    h.onTurn = () => ({ ok: false, stopped: true });
    h.service.relay(t.id, "and another");
    await flush();
    expect(h.turns).toHaveLength(4);
    record = h.store.get(t.id)!;
    expect(record.pendingInput).toHaveLength(2);
    expect(record.heldThrough).toBe(2);
    // The next message brings everything held back, said to be possibly seen.
    h.onTurn = () => ({ ok: true });
    h.service.relay(t.id, "third");
    await flush();
    expect(h.turns).toHaveLength(5);
    expect(h.turns[4].prompt).toContain("one more thing");
    expect(h.turns[4].prompt).toContain("and another");
    expect(h.turns[4].prompt).toContain('type="subsession-redelivery"');
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
    // Held inputs survive a restart without a turn being started for them.
    h.onTurn = () => ({ ok: false, stopped: true });
    h.service.relay(t.id, "fourth");
    await flush();
    expect(h.turns).toHaveLength(6);
    h.service.stop();
    const h2 = harness();
    h2.service.start();
    await flush();
    expect(h2.turns).toHaveLength(0);
    expect(h2.store.get(t.id)?.pendingInput.map((i) => i.text).join()).toContain("fourth");
  });

  it("keeps the input a turn answered when its message could not be delivered, and sends it again", async () => {
    let n = 0;
    const h = harness({}, async (turn, hh) => {
      n += 1;
      if (n === 1) { hh.service.noteToolUse(turn.key); hh.store.transition("s1", "stuck"); return { ok: true }; }
      // Answer the relay; the send may fail.
      await hh.service.notify(turn.key, `answer ${n}`);
      if (n >= 3) hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.waitingOn).toBe("owner");
    h.noteWriteFails = 1;
    h.service.ownerMessage("dm:owner", t.id, "what is the status?");
    await flush();
    // Turn 2's answer was lost (its note could not be saved): the relay stayed and turn 3 got it again.
    expect(h.turns).toHaveLength(3);
    expect(h.turns[2].prompt).toContain("what is the status?");
    expect(h.turns[2].prompt).toContain('name="answer"');
    const answers = messageNotes(h).filter((n) => n.includes("answer "));
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain("answer 3");
    expect(h.store.get(t.id)!.sent.map((m) => m.text)).toEqual(["answer 3"]);
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
  });

  it("a background report on a task waiting on something external queues it with a continue", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 1) hh.cron.set(turn.key, 1);
      else { hh.cron.delete(turn.key); hh.service.finish(turn.key, "ok"); }
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.waitingOn).toBe("external");
    h.service.onBackgroundReport(t.sessionKey);
    await flush();
    expect(h.store.get(t.id)!.transitions.map((x) => x.event)).toContain("background_report");
    expect(h.turns[1].prompt).toContain("A background task of yours reported back");
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("tells the owning scope, not a hardcoded owner key", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h, "group thing", "telegram:-100123");
    await flush();
    // The pause notice and the task's words go to the group's own session, never the owner's DM.
    expect(noticeNotes(h, "telegram:-100123")).toHaveLength(1);
    await h.service.notify(t.sessionKey, "need a decision");
    const words = messageNotes(h, "telegram:-100123");
    expect(words).toHaveLength(1);
    expect(words[0]).toContain('Sub-session s1 ("group thing")');
    expect(words[0]).toContain("need a decision");
    expect(new Set(h.messageWakes)).toEqual(new Set(["telegram:-100123"]));
    expect(h.notes.get("dm:owner")).toBeUndefined();
    expect(h.notices).toEqual([]);
    expect(h.service.list("dm:owner")).toEqual([]);
    expect(h.service.parentKeyOf(t.sessionKey)).toBe("telegram:-100123");
  });
});

describe("SubsessionService: a later task_finish keeps an unread report", () => {
  it("keeps the first report beside the second while its note is unread; task_progress shows both", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 2) hh.service.reopen(turn.key);
      hh.service.finish(turn.key, `report ${n}`);
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.service.relay(t.id, "one more thing").ok).toBe(true);
    await flush();
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ report: "report 2", reportSeq: 2, earlierReports: [{ seq: 1, text: "report 1" }] });
    const { formatTaskDetail } = await import("../src/mcp/subsession-tools.js");
    const detail = formatTaskDetail(record);
    expect(detail).toContain("Earlier report #1");
    expect(detail).toContain("report 1");
    expect(detail).toContain("Report #2:");
    const notes = (h.notes.get("dm:owner") ?? []).filter((x) => x.includes('name="s1#2"'));
    expect(notes[0]).toContain("#1");

    // Once both are read, a third finish keeps nothing new.
    h.notes.set("dm:owner", []);
    h.service.relay(t.id, "and again");
    h.onTurn = working((turn, hh) => { hh.service.reopen(turn.key); hh.service.finish(turn.key, "report 3"); });
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ report: "report 3", reportSeq: 3 });
    expect(h.store.get(t.id)?.earlierReports).toBeUndefined();
  });

  it("keeps the newest reports it replaced, read ones too, with their round and time", async () => {
    const h = harness({}, working((turn, hh) => { hh.service.finish(turn.key, "report 1"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    const times = [h.store.get(t.id)!.reportAt!];
    for (let n = 2; n <= 7; n++) {
      h.notes.set("dm:owner", []); // every report so far was read
      h.onTurn = working((turn, hh) => { hh.service.reopen(turn.key); hh.service.finish(turn.key, n === 6 ? "r".repeat(PAST_REPORT_MAX + 5) : `report ${n}`); });
      expect(h.service.relay(t.id, `again ${n}`).ok).toBe(true);
      await flush();
      times.push(h.store.get(t.id)!.reportAt!);
    }
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ report: "report 7", reportSeq: 7 });
    expect(record.earlierReports).toBeUndefined();
    expect(record.pastReports?.map((p) => [p.seq, p.at])).toEqual([2, 3, 4, 5, 6].map((seq) => [seq, times[seq - 1]]));
    expect(record.pastReports?.[0].text).toBe("report 2");
    expect(record.pastReports?.at(-1)).toMatchObject({ text: "r".repeat(PAST_REPORT_MAX), cut: true });
  });

  it("dates a replaced report from the log on a record that did not keep its time", async () => {
    const h = harness({}, working((turn, hh) => { hh.service.finish(turn.key, "report 1"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    h.store.update(t.id, (r) => { delete r.reportAt; for (const e of r.transitions) if (e.event === "finish") e.at = 1234; });
    h.onTurn = working((turn, hh) => { hh.service.reopen(turn.key); hh.service.finish(turn.key, "report 2"); });
    h.service.relay(t.id, "again");
    await flush();
    expect(h.store.get(t.id)?.pastReports).toEqual([{ seq: 1, at: 1234, after: 0, text: "report 1" }]);
  });

  it("keeps each report's place in the conversation, whatever the clock says", async () => {
    const h = harness({}, working((turn, hh) => { hh.service.reply(turn.key, "started"); hh.service.finish(turn.key, "report 1"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ report: "report 1", reportAfter: 1 });
    h.onTurn = working((turn, hh) => { hh.service.reopen(turn.key); hh.service.reply(turn.key, "again"); hh.service.finish(turn.key, "report 2"); });
    h.service.ownerMessage("dm:owner", t.id, "one more thing");
    await flush();
    const record = h.store.get(t.id)!;
    expect(record.conversation.map((e) => e.text)).toEqual(["started", "one more thing", "again"]);
    expect(record.pastReports).toMatchObject([{ seq: 1, after: 1 }]);
    expect(record.reportAfter).toBe(3);
  });

  it("is answering the owner only while the turn that has their word runs, not the one it came during", async () => {
    const seen: boolean[] = [];
    const look = (hh: Harness, key: string) => seen.push(hh.service.answering(hh.store.byKey(key)!));
    const h = harness({}, working((turn, hh) => { hh.service.finish(turn.key, "report 1"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    // The turn that finishes again carries the message its new report answers; one more comes before it ends.
    let turns = 0;
    h.onTurn = working((turn, hh) => {
      turns += 1;
      if (turns > 1) { look(hh, turn.key); void hh.service.reply(turn.key, "It does."); return; }
      hh.service.reopen(turn.key);
      hh.service.finish(turn.key, "report 2");
      look(hh, turn.key);
      expect(hh.service.ownerMessage("dm:owner", t.id, "and this?", { messageId: "m2" }).ok).toBe(true);
      look(hh, turn.key);
    });
    expect(h.service.ownerMessage("dm:owner", t.id, "once more", { messageId: "m1" }).ok).toBe(true);
    await flush();
    look(h, t.sessionKey);
    expect(seen).toEqual([false, false, true, false]);
  });

  it("keeps every unread earlier report, however many (no cap drops one)", async () => {
    const h = harness({}, working((turn, hh) => { hh.service.finish(turn.key, "report 1"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    for (let n = 2; n <= 12; n++) {
      h.onTurn = working((turn, hh) => { hh.service.reopen(turn.key); hh.service.finish(turn.key, `report ${n}`); });
      expect(h.service.relay(t.id, `again ${n}`).ok).toBe(true);
      await flush();
    }
    const record = h.store.get(t.id)!;
    expect(record.reportSeq).toBe(12);
    expect(record.earlierReports?.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(record.earlierReports?.[0].text).toBe("report 1");
  });

  it("writes the note of a kept earlier report whose own note was lost, before the later report's", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "report 1")));
    h.noteWriteFails = 100; // report 1's note never reaches disk
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportDelivered: false });
    // Woken and reopened; Tomo restarts mid-turn, and the memory-only note dies with it.
    h.onTurn = (turn, hh) => { hh.service.reopen(turn.key); return new Promise(() => {}); };
    expect(h.service.relay(t.id, "one more thing").ok).toBe(true);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("active");
    h.service.stop();

    const h2 = harness({}, working((turn, hh) => hh.service.finish(turn.key, "report 2")));
    h2.sdk.add(t.sessionKey);
    h2.service.recoverAtStartup();
    h2.service.start();
    await flush();
    expect(h2.store.get(t.id)).toMatchObject({ status: "finished", reportSeq: 2, reportDelivered: true, earlierReports: [{ seq: 1, text: "report 1", noted: true }] });
    const notes = (h2.notes.get("dm:owner") ?? []).filter((n) => n.includes('type="subsession-report"'));
    expect(notes.find((n) => n.includes('name="s1#1"'))).toContain("report 1");
    expect(notes.find((n) => n.includes('name="s1#2"'))).toContain("report 2");
  });

  it("never archives a task holding an earlier report whose note was never written", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "report 2")));
    h.service.start();
    const t = spawn(h);
    await flush();
    h.store.update(t.id, (r) => { r.earlierReports = [{ seq: 1, text: "report 1" }]; r.endedAt = Date.now() - FINISHED_KEEP_MS - 60_000; });
    const h2 = harness(); // every note read
    h2.service.recoverAtStartup();
    expect(h2.store.get(t.id)?.status).toBe("finished");
  });

  it("keeps a finished task while an earlier kept report is unread", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 2) hh.service.reopen(turn.key);
      hh.service.finish(turn.key, `report ${n}`);
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "one more thing");
    await flush();
    // The second report's note was read, the first's was not.
    h.notes.set("dm:owner", (h.notes.get("dm:owner") ?? []).filter((x) => !x.includes('name="s1#2"')));
    h.store.update(t.id, (r) => { r.endedAt = Date.now() - FINISHED_KEEP_MS - 60_000; });
    const h2 = harness();
    h2.notes = h.notes;
    h2.service.recoverAtStartup();
    expect(h2.store.get(t.id)?.status).toBe("finished");
  });
});

describe("SubsessionService: task_finish never leaves input unread", () => {
  it("refuses while input arrived during the turn; the task stays active and gets it next turn", async () => {
    const results: unknown[] = [];
    const h = harness({}, working((turn, hh) => {
      if (hh.turns.length === 1) hh.service.relay("s1", "also do the docs");
      results.push(hh.service.finish(turn.key, `report ${hh.turns.length}`));
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(results[0]).toMatchObject({ ok: false, unread: 1 });
    // The refused turn's report never went out; the relay was its next turn.
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1].prompt).toContain("also do the docs");
    expect(results[1]).toMatchObject({ ok: true });
    const done = h.store.get(t.id)!;
    expect(done).toMatchObject({ status: "finished", report: "report 2", reportSeq: 1, pendingInput: [] });
    expect(done.transitions.filter((x) => x.event === "finish")).toHaveLength(1);
  });

  it("the input the turn carries does not block it; outside a driver turn all pending input is unread", async () => {
    const h = harness({}, working((turn, hh) => {
      if (turn.prompt.includes("finish up")) hh.service.finish(turn.key, "ok");
      else hh.cron.set(turn.key, 1);
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "finish up");
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
    expect(h.turns).toHaveLength(2);
    // No driver turn in flight: a background turn's call, refused for what it never read.
    const h2 = harness({}, () => new Promise(() => {}));
    h2.service.recoverAtStartup();
    const t2 = spawn(h2);
    h2.store.transition(t2.id, "start");
    h2.store.update(t2.id, (r) => { appendInput(r, "x", HARNESS); });
    expect(h2.service.finish(t2.sessionKey, "ok")).toMatchObject({ ok: false, unread: 1 });
  });

  it("retrying in the same turn stays refused; after MAX_FINISH_REFUSALS turns with unread input not going down it finishes and quotes it", async () => {
    const results: Array<{ ok: boolean; unread?: number }> = [];
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n > 4) return;
      // More keeps arriving every turn, as fast as it is read.
      hh.service.relay("s1", `relay ${n}`);
      for (let i = 0; i < 3; i++) {
        const r = hh.service.finish(turn.key, `report ${n}`) as { ok: boolean; unread?: number };
        results.push(r);
        if (r.ok) break; // finished: a second finish would be illegal
      }
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(MAX_FINISH_REFUSALS).toBe(3);
    // Three turns refused (every retry in them too), the fourth goes through.
    expect(results.slice(0, 9).every((r) => !r.ok && r.unread === 1)).toBe(true);
    expect(results[9]).toMatchObject({ ok: true });
    const rec = h.store.get(t.id)!;
    expect(rec.report).toMatch(/^\[Tomo: this task finished with 1 message it never read[^]*1\. relay 4\n[^]*\]\n\nreport 4\n\n\[Tomo: the 1 unread message in full:\]\n1\. <tomo-event type="subsession-relay"[^]*\| relay 4[^]*<\/tomo-event>$/);
    // Not dropped: a finished task still answers it (the turn after the finish).
    expect(h.turns[4].prompt).toContain("relay 4");
    expect(rec.status).toBe("finished");
  });

  it("refused turns count only in a row: a turn without a refusal starts the streak over", async () => {
    const results: Array<{ ok: boolean }> = [];
    // Turns 1-3 refused, turn 4 handles its input without finishing, then
    // turns 5-7 are refused again: only the eighth may be forced through.
    const h = harness({}, working((turn, hh) => {
      const k = hh.turns.length;
      if (k === 4) return;
      if (k <= 8) hh.service.relay("s1", `r${k}`);
      results.push(hh.service.finish(turn.key, "done") as { ok: boolean });
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(results.map((r) => r.ok)).toEqual([false, false, false, false, false, false, true]);
  });

  it("a refused turn with less unread than the last does not count, and alternating cannot refuse forever", async () => {
    const results: Array<{ ok: boolean }> = [];
    // Unread per turn: 2, 1, 2, 1, 2 — counted 1, (not), 2, (not), 3; then forced.
    const arrivals = [2, 1, 2, 1, 2, 1, 0];
    const h = harness({}, working((turn, hh) => {
      const k = hh.turns.length - 1;
      for (let i = 0; i < arrivals[k]; i++) hh.service.relay("s1", `r${k}.${i}`);
      results.push(hh.service.finish(turn.key, "done") as { ok: boolean });
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(results.map((r) => r.ok)).toEqual([false, false, false, false, false, true]);
  });

  it("a retry in the same turn that sees more unread does not reset the streak next turn", async () => {
    const results: Array<{ ok: boolean }> = [];
    // Each turn: refused with 1 unread, one more lands, retried (2 unread).
    const h = harness({}, working((turn, hh) => {
      const k = hh.turns.length;
      if (k > 4) return;
      hh.service.relay("s1", `a${k}`);
      results.push(hh.service.finish(turn.key, "done") as { ok: boolean });
      if (k === 4) return;
      hh.service.relay("s1", `b${k}`);
      results.push(hh.service.finish(turn.key, "done") as { ok: boolean });
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(results.map((r) => r.ok)).toEqual([false, false, false, false, false, false, true]);
  });

  it("once three refused turns in a row are done, the next finish goes through even if less is unread", async () => {
    const results: Array<{ ok: boolean }> = [];
    const arrivals = [2, 2, 2, 1, 0];
    const h = harness({}, working((turn, hh) => {
      const k = hh.turns.length - 1;
      for (let i = 0; i < (arrivals[k] ?? 0); i++) hh.service.relay("s1", `r${k}.${i}`);
      results.push(hh.service.finish(turn.key, "done") as { ok: boolean });
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(results.slice(0, 4).map((r) => r.ok)).toEqual([false, false, false, true]);
  });
});

describe("SubsessionService: the task_finish refusal streak", () => {
  it("a compact turn between refused turns does not start the streak over", async () => {
    const results: Array<{ ok: boolean }> = [];
    // A /compact owed after every turn (an older record's compactPending): one runs before each.
    const h = harness({}, working((turn, hh) => {
      hh.context.set(turn.key, { used: 5000, estimated: false });
      if (turn.bare) return;
      hh.store.update(turn.key.slice("task:".length), (r) => { r.compactPending = true; });
      const k = results.length;
      if (k > 4) return;
      hh.service.relay("s1", `r${k}`);
      results.push(hh.service.finish(turn.key, "done") as { ok: boolean });
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns.filter((x) => x.bare).length).toBeGreaterThanOrEqual(3);
    expect(results.slice(0, 4).map((r) => r.ok)).toEqual([false, false, false, true]);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("a background turn's task_finish is refused while input it never read is pending", async () => {
    const h = harness({}, working((turn, hh) => { hh.cron.set(turn.key, 1); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    // A check-back landed; no turn of the task's own has carried it.
    h.store.update(t.id, (r) => { appendInput(r, "check on the build", HARNESS); });
    // No driver turn in flight: the call is a background turn's.
    expect(h.service.finish(t.sessionKey, "done")).toMatchObject({ ok: false, unread: 1 });
    expect(h.store.get(t.id)?.status).toBe("waiting");
    // Not counted toward the streak: refusing it again and again never forces it.
    for (let i = 0; i < MAX_FINISH_REFUSALS + 1; i++) expect(h.service.finish(t.sessionKey, "done")).toMatchObject({ ok: false, unread: 1 });
    const refusals = h.service["finishing"].finishRefusals;
    expect(refusals.has(t.id)).toBe(false);
    // Once nothing is unread, it finishes.
    h.store.update(t.id, (r) => { r.pendingInput = []; });
    expect(h.service.finish(t.sessionKey, "done").ok).toBe(true);
  });

  it("a background turn's task_finish does not wait for input held for the owner's wake", async () => {
    const h = harness({}, working((turn, hh) => { hh.service.ask(turn.key, "which one?"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    // At a spend cap instead of on its question: only the owner's word wakes it.
    h.store.update(t.id, (r) => { delete r.askViaMain; r.pausedBy = { kind: "budget" }; });
    // A note from the main session: held for the owner's wake, no turn for it.
    h.service.relay(t.id, "fyi, the build is green");
    const held = h.store.get(t.id)!;
    expect(held.pendingInput).toHaveLength(1);
    expect(held.heldThrough).toBe(held.pendingInput[0].seq);
    expect(h.service.finish(t.sessionKey, "done").ok).toBe(true);
    expect(h.store.get(t.id)?.pendingInput).toHaveLength(1);
  });

  it("a forced finish quotes each unread message whole: the main session's note and the owner's message", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n > 4) return;
      if (n === 4) {
        hh.service.relay("s1", "also update the deployment guide");
        hh.service.ownerMessage("dm:owner", "s1", "and the README");
      } else hh.service.relay("s1", `relay ${n}`);
      hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    const rec = h.store.get(t.id)!;
    expect(rec.status).toBe("finished");
    const full = rec.report!.split(/unread messages? in full:\]/)[1];
    expect(full).toContain("also update the deployment guide");
    expect(full).toContain("and the README");
  });

  it("a forced finish puts the unread count and their starts inside the note's excerpt, and each in full in the report", async () => {
    const long = `${"x".repeat(2000)} THE END`;
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n > 4) return;
      hh.service.relay("s1", n === 4 ? long : `relay ${n}`);
      if (n === 4) hh.service.relay("s1", "second unread");
      hh.service.finish(turn.key, `report ${n} ${"y".repeat(800)}`);
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    const rec = h.store.get(t.id)!;
    expect(rec.status).toBe("finished");
    expect(rec.report).toContain(long);
    expect(rec.report).toContain("2. second unread");
    const note = h.notes.get("dm:owner")!.find((x) => x.includes('type="subsession-report"'))!;
    expect(note).toContain("finished with 2 messages it never read");
    expect(note).toContain("2. second unread");
    expect(note).toContain("read it with task_progress");
  });
});

describe("progress, plan and updates", () => {
  /** Started, with a first turn that never ends: the record only moves when the test says. */
  const idle = () => { const h = harness({}, () => new Promise(() => {})); h.service.start(); return h; };

  it("files a done step once, even when the whole done list is sent again, and never shows it ahead too", () => {
    const h = idle();
    const t = spawn(h);
    h.service.setPlan(t.sessionKey, [{ step: "A", status: "in_progress" }, { step: "B" }, { step: "C" }]);
    h.service.setPlan(t.sessionKey, [{ step: "B", status: "in_progress" }, { step: "C" }], [{ step: "A", result: "ok" }]);
    h.service.setPlan(t.sessionKey, [{ step: "C", status: "in_progress" }], [{ step: "A", result: "ok" }, { step: "B" }]);
    // Sent as done while still listed ahead: it is done.
    h.service.setPlan(t.sessionKey, [{ step: "C", status: "in_progress" }], [{ step: "A" }, { step: "B" }, { step: "C" }]);
    const r = h.store.get(t.id)!;
    expect(r.doneSteps?.map((d) => d.text)).toEqual(["A", "B", "C"]);
    expect(r.plan).toBeUndefined();
    expect(r.updates).toBeUndefined();
    // Sent again with another result: that result replaces the one it had.
    h.service.setPlan(t.sessionKey, [], [{ step: "A", result: "better" }]);
    expect(h.store.get(t.id)?.doneSteps?.map((d) => [d.text, d.result])).toEqual([["A", "better"], ["B", undefined], ["C", undefined]]);
  });

  it("files a step done again when it was added back to the plan and finished again", () => {
    const h = idle();
    const t = spawn(h);
    h.service.setPlan(t.sessionKey, [{ step: "Wait for CI", status: "in_progress" }]);
    h.service.setPlan(t.sessionKey, [], [{ step: "Wait for CI" }]);
    h.service.setPlan(t.sessionKey, [{ step: "Wait for CI", status: "in_progress" }]);
    h.service.setPlan(t.sessionKey, [], [{ step: "Wait for CI" }]);
    expect(h.store.get(t.id)?.doneSteps?.map((d) => d.text)).toEqual(["Wait for CI", "Wait for CI"]);
  });

  it("a refused or unchanged plan writes nothing to the table", () => {
    let writes = 0;
    const h = idle();
    const t = spawn(h);
    h.service.setPlan(t.sessionKey, [{ step: "A", status: "in_progress" }, { step: "B" }]);
    const store = new SubsessionStore(path, { onChange: () => { writes += 1; } });
    const before = JSON.stringify(readTableFile(path));
    store.update(t.id, () => {});
    store.update(t.id, (r) => { r.plan = [{ text: "A", status: "in_progress" }, { text: "B", status: "pending" }]; });
    expect(writes).toBe(0);
    expect(JSON.stringify(readTableFile(path))).toBe(before);
    expect(h.service.setPlan(t.sessionKey, [{ step: "C" }])).toEqual({ ok: false, error: "reason_required", missing: ["A", "B"] });
    expect(h.service.setPlan(t.sessionKey, [{ step: "A", status: "in_progress" }, { step: "B" }]).ok).toBe(true);
    expect(JSON.stringify(readTableFile(path))).toBe(before);
    store.update(t.id, (r) => { r.plan = [{ text: "A", status: "in_progress" }]; });
    expect(writes).toBe(1);
  });

  it("refuses two steps that read the same, so a done step is never ambiguous", () => {
    const h = idle();
    const t = spawn(h);
    const before = JSON.stringify(readTableFile(path));
    // Alike once trimmed and cut to one line, too.
    for (const steps of [[{ step: "run tests" }, { step: "build" }, { step: "run tests" }], [{ step: "run tests" }, { step: " run tests\nnow" }]]) {
      expect(h.service.setPlan(t.sessionKey, steps)).toEqual({ ok: false, error: "duplicate_step" });
    }
    expect(JSON.stringify(readTableFile(path))).toBe(before);
    expect(h.store.get(t.id)!.plan).toBeUndefined();
    // Steps that differ only past the length a step is cut at are alike too.
    expect(h.service.setPlan(t.sessionKey, [{ step: `${"x".repeat(PLAN_STEP_MAX)}1` }, { step: `${"x".repeat(PLAN_STEP_MAX)}2` }])).toEqual({ ok: false, error: "duplicate_step" });
    // Its own words for the second: saved, and finishing the first leaves the second.
    h.service.setPlan(t.sessionKey, [{ step: "run tests", status: "in_progress" }, { step: "build" }, { step: "run tests again" }]);
    const call = () => h.service.setPlan(t.sessionKey, [{ step: "build", status: "in_progress" }, { step: "run tests again" }], [{ step: "run tests" }]);
    expect(call().ok).toBe(true);
    // The same call again (a retry) changes nothing: the other step stays, nothing is filed twice.
    expect(call().ok).toBe(true);
    expect(h.store.get(t.id)!.plan?.map((s) => s.text)).toEqual(["build", "run tests again"]);
    expect(h.store.get(t.id)!.doneSteps?.map((d) => d.text)).toEqual(["run tests"]);
    // The same step twice in one done list is filed once.
    expect(h.service.setPlan(t.sessionKey, [{ step: "run tests again" }], [{ step: "build" }, { step: "build" }]).ok).toBe(true);
    expect(h.store.get(t.id)!.doneSteps?.map((d) => d.text)).toEqual(["run tests", "build"]);
  });

  it("reads a stored plan with two steps alike as one", () => {
    const h = idle();
    const t = spawn(h);
    const table = readTableFile(path);
    table.tasks[0].plan = [{ text: "a", status: "in_progress" }, { text: "b" }, { text: "a" }];
    writeTableFile(path, table);
    expect(new SubsessionStore(path).get(t.id)!.plan).toEqual([{ text: "a", status: "in_progress" }, { text: "b", status: "pending" }]);
    // The step in progress is kept in progress, whichever copy held it.
    table.tasks[0].plan = [{ text: "a" }, { text: "b" }, { text: "a", status: "in_progress" }];
    writeTableFile(path, table);
    expect(new SubsessionStore(path).get(t.id)!.plan).toEqual([{ text: "a", status: "in_progress" }, { text: "b", status: "pending" }]);
  });

  it("a refused plan files none of its done steps either", () => {
    const h = idle();
    const t = spawn(h);
    h.service.setPlan(t.sessionKey, [{ step: "A", status: "in_progress" }, { step: "B" }]);
    expect(h.service.setPlan(t.sessionKey, [{ step: "C" }], [{ step: "A" }])).toEqual({ ok: false, error: "reason_required", missing: ["B"] });
    expect(h.store.get(t.id)?.doneSteps).toBeUndefined();
    expect(h.store.get(t.id)?.plan?.map((s) => s.text)).toEqual(["A", "B"]);
  });

  it("keeps each decision or change with its time, a repeat once, blanks never, newest UPDATES_KEEP", () => {
    const h = idle();
    const t = spawn(h);
    h.service.postUpdate(t.sessionKey, "Went with approach B");
    h.service.postUpdate(t.sessionKey, "Went with approach B");
    h.service.postUpdate(t.sessionKey, "  ");
    // Every line is kept, joined into one: a reason on the next line is not lost.
    h.service.postUpdate(t.sessionKey, "Blocked on CI\n  details");
    expect(h.store.get(t.id)!.updates?.map((u) => u.text)).toEqual(["Went with approach B", "Blocked on CI details"]);
    expect(h.store.get(t.id)!.updates?.every((u) => typeof u.at === "number")).toBe(true);
    for (let i = 0; i < UPDATES_KEEP + 5; i++) h.service.postUpdate(t.sessionKey, `u${i}`);
    const updates = h.store.get(t.id)!.updates!;
    expect(updates).toHaveLength(UPDATES_KEEP);
    expect(updates.at(-1)?.text).toBe(`u${UPDATES_KEEP + 4}`);
  });

  it("bounds a plan, keeps done steps with their results, and files a step reported done twice in a row once", () => {
    const h = idle();
    const t = spawn(h);
    const many = Array.from({ length: PLAN_MAX_STEPS + 3 }, (_, i) => ({ step: `s${i} ${"x".repeat(PLAN_STEP_MAX)}` }));
    h.service.setPlan(t.sessionKey, many);
    const plan = h.store.get(t.id)!.plan!;
    expect(plan).toHaveLength(PLAN_MAX_STEPS);
    expect(Array.from(plan[0].text)).toHaveLength(PLAN_STEP_MAX);
    expect(h.service.setPlan(t.sessionKey, [], [{ step: "a", result: "ok" }], "replanned").ok).toBe(true);
    h.service.setPlan(t.sessionKey, [], [{ step: "a", result: "ok" }]);
    expect(h.store.get(t.id)!.doneSteps).toEqual([{ at: expect.any(Number), text: "a", result: "ok" }]);
    expect(h.store.get(t.id)!.plan).toBeUndefined();
    h.service.setPlan(t.sessionKey, [], [{ step: "b", result: "merged\n  after a rebase" }]);
    expect(h.store.get(t.id)!.doneSteps?.at(-1)).toMatchObject({ text: "b", result: "merged after a rebase" });
    for (let i = 0; i < DONE_STEPS_KEEP + 2; i++) h.service.setPlan(t.sessionKey, [], [{ step: `d${i}` }]);
    expect(h.store.get(t.id)!.doneSteps).toHaveLength(DONE_STEPS_KEEP);
    // The trimmed list is not the count; a reopened task counts from nothing.
    expect(h.store.get(t.id)!.stepsDone).toBeGreaterThan(DONE_STEPS_KEEP);
    h.service.finish(t.sessionKey, "done");
    expect(h.service.reopen(t.sessionKey).ok).toBe(true);
    expect(h.store.get(t.id)!.stepsDone).toBe(0);
  });

  describe("steps not ticked when the task finishes", () => {
    const seen = (h: ReturnType<typeof idle>, id: string) => {
      const { plan, step, progress } = subsessionDetail(h.store.get(id)!, h.store.get(id)!.parentKey, Date.now(), false)!;
      return { plan: plan?.map((s) => `${s.status}: ${s.text}`), step, progress };
    };
    const finished = () => {
      const h = idle();
      const t = spawn(h);
      h.service.setPlan(t.sessionKey, [{ step: "B", status: "in_progress" }, { step: "C" }], [{ step: "A" }]);
      expect(seen(h, t.id)).toEqual({ plan: ["in_progress: B", "pending: C"], step: "B", progress: { done: 1, total: 3 } });
      expect(h.service.finish(t.sessionKey, "done").ok).toBe(true);
      return { h, t };
    };
    const left = { plan: ["left: B", "left: C"], step: undefined, progress: undefined };

    it("are left, and nothing is under way or counted", () => {
      const { h, t } = finished();
      expect(seen(h, t.id)).toEqual(left);
    });

    it("stay left after a reopen, across a re-read and a second finish", () => {
      const { h, t } = finished();
      expect(h.service.reopen(t.sessionKey).ok).toBe(true);
      expect(seen(h, t.id)).toEqual(left);
      expect(new SubsessionStore(h.store.path).get(t.id)!.plan!.map((s) => s.status)).toEqual(["left", "left"]);
      h.service.finish(t.sessionKey, "done again");
      h.service.reopen(t.sessionKey);
      expect(seen(h, t.id)).toEqual(left);
    });

    it("give way to the plan set after a reopen, even one in the same words", () => {
      const { h, t } = finished();
      h.service.reopen(t.sessionKey);
      expect(h.service.setPlan(t.sessionKey, [{ step: "B" }, { step: "C", status: "in_progress" }, { step: "D" }]).ok).toBe(true);
      expect(seen(h, t.id)).toEqual({ plan: ["pending: B", "in_progress: C", "pending: D"], step: "C", progress: { done: 0, total: 3 } });
    });

    it("need no reason to be dropped, before the reopen or after it; the new plan's own steps do", () => {
      for (const reopenFirst of [true, false]) {
        const { h, t } = finished();
        if (reopenFirst) h.service.reopen(t.sessionKey);
        expect(h.service.setPlan(t.sessionKey, [{ step: "E", status: "in_progress" }, { step: "F" }]).ok).toBe(true);
        if (!reopenFirst) h.service.reopen(t.sessionKey);
        expect(seen(h, t.id)).toEqual({ plan: ["in_progress: E", "pending: F"], step: "E", progress: { done: 0, total: 2 } });
        expect(h.store.get(t.id)!.doneSteps!.map((s) => s.text)).toEqual(["A"]);
        expect(h.service.setPlan(t.sessionKey, [{ step: "F" }])).toEqual({ ok: false, error: "reason_required", missing: ["E"] });
      }
    });

    it("give way to a plan set between the finish and the reopen, for that reopen only", () => {
      const { h, t } = finished();
      h.service.setPlan(t.sessionKey, [{ step: "D", status: "in_progress" }], [{ step: "B" }, { step: "C" }]);
      expect(seen(h, t.id)).toMatchObject({ plan: ["left: D"], step: undefined });
      h.service.reopen(t.sessionKey);
      expect(seen(h, t.id)).toEqual({ plan: ["in_progress: D"], step: "D", progress: { done: 0, total: 1 } });
      h.service.finish(t.sessionKey, "done again");
      h.service.reopen(t.sessionKey);
      expect(seen(h, t.id)).toEqual({ plan: ["left: D"], step: undefined, progress: undefined });
    });
  });

  it("asks for a reason to drop, reword or reorder a step still ahead, and files it as an update", () => {
    const h = idle();
    const t = spawn(h);
    expect(h.service.setPlan(t.sessionKey, [{ step: "A", status: "in_progress" }, { step: "B" }, { step: "C" }]).ok).toBe(true);
    // Free: a status move, a step done, steps added at the end.
    expect(h.service.setPlan(t.sessionKey, [{ step: "B", status: "in_progress" }, { step: "C" }, { step: "D" }], [{ step: "A" }]).ok).toBe(true);
    // Dropping C, rewording C, reordering: refused without a reason, nothing written.
    // The refusal names the steps that left the plan (none for a reorder).
    for (const [steps, missing] of [
      [[{ step: "B" }, { step: "D" }], ["C"]],
      [[{ step: "B" }, { step: "C, faster" }, { step: "D" }], ["C"]],
      [[{ step: "C" }, { step: "B" }, { step: "D" }], []],
    ] as const) {
      expect(h.service.setPlan(t.sessionKey, [...steps])).toEqual({ ok: false, error: "reason_required", missing });
    }
    // Inserting before a kept step is a reorder too; done in the same call never needs one.
    expect(h.service.setPlan(t.sessionKey, [{ step: "X" }, { step: "B" }, { step: "C" }, { step: "D" }]).ok).toBe(false);
    expect(h.store.get(t.id)!.plan?.map((s) => s.text)).toEqual(["B", "C", "D"]);
    expect(h.store.get(t.id)!.updates).toBeUndefined();
    expect(h.service.setPlan(t.sessionKey, [{ step: "D", status: "in_progress" }], [{ step: "B" }], "C turned out to be unnecessary").ok).toBe(true);
    expect(h.store.get(t.id)!.updates).toEqual([{ at: expect.any(Number), kind: "plan", text: "C turned out to be unnecessary" }]);
    // A reason with no change to the plan files nothing.
    h.service.setPlan(t.sessionKey, [{ step: "D", status: "in_progress" }], [], "again");
    expect(h.store.get(t.id)!.updates).toHaveLength(1);
    // Clearing the plan at the end, with every step done, needs none.
    expect(h.service.setPlan(t.sessionKey, [], [{ step: "D" }]).ok).toBe(true);
  });

  it("a changed plan or an update counts as progress; the same plan again does not on its own", async () => {
    let n = 0;
    const h = harness({}, (turn, hh) => {
      n += 1;
      if (n % 2) hh.service.setPlan(turn.key, [{ step: `step ${n}`, status: "in_progress" }], n > 1 ? [{ step: `step ${n - 2}` }] : []);
      else hh.service.postUpdate(turn.key, `decided ${n}`);
      if (n === 6) hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("finished");
    expect(h.store.get(t.id)?.updates?.map((u) => u.text)).toEqual(["decided 2", "decided 4", "decided 6"]);

    // Called here directly, with no tool call: the first turn set it
    // (progress); the next three changed nothing.
    const same = harness({}, (turn, hh) => { hh.service.setPlan(turn.key, [{ step: "stuck" }]); return { ok: true }; });
    same.service.start();
    const u = spawn(same);
    await flush();
    expect(same.turns).toHaveLength(4);
    expect(same.store.get(u.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });

    // Through the tool, the call itself counts as using a tool, as any tool
    // call does: a task_plan or task_update that changed nothing never trips
    // the pause.
    let calls = 0;
    const other = harness({}, (turn, hh) => {
      calls += 1;
      hh.service.setPlan(turn.key, [{ step: "stuck" }]);
      hh.service.postUpdate(turn.key, "same line");
      hh.service.noteToolUse(turn.key);
      if (calls > 5) hh.service.finish(turn.key, "ok");
      return { ok: true };
    });
    other.service.start();
    const v = spawn(other);
    await flush();
    expect(other.turns.length).toBeGreaterThan(4);
    expect(other.store.get(v.id)?.status).toBe("finished");
  });

  it("loads a record written before plans and updates existed, and drops malformed entries", () => {
    const h = idle();
    const t = spawn(h);
    const table = readTableFile(path);
    // The old task_progress line: read without it.
    table.tasks[0].progress = "x";
    writeTableFile(path, table);
    const old = new SubsessionStore(path).get(t.id)!;
    expect(old).not.toHaveProperty("progress");
    expect(old.plan).toBeUndefined();
    expect(old.doneSteps).toBeUndefined();
    expect(old.updates).toBeUndefined();
    const events = table.tasks[0].transitions.map((x: { event: string }) => x.event);
    table.tasks[0].transitions.push(null, { at: 1e20, from: "queued", to: "active", event: "start" }, { at: 9, to: 3, event: "start" });
    table.tasks[0].updates = [{ at: 1e20, text: "far future" }, { at: -1, text: "before the epoch" }, { at: 0.5, text: "why", kind: "plan" }, { at: 0.7, text: "odd kind", kind: "nope" }, { at: 1, text: "ok" }, { at: "1", text: "bad time" }, { at: 2 }, null, { at: 3, text: "line\nmore" }, { at: 5, text: " " }];
    table.tasks[0].doneSteps = [{ at: Number.MAX_VALUE, text: "huge" }, { at: 4, text: "done", result: 7 }, { at: 6, text: "also", result: "fine" }, "nope"];
    table.tasks[0].plan = [{ text: "a", status: "in_progress" }, { text: "b", status: "weird" }, { text: 3 }, "c"];
    writeTableFile(path, table);
    const loaded = new SubsessionStore(path).get(t.id)!;
    expect(loaded.updates).toEqual([{ at: 0.5, text: "why", kind: "plan" }, { at: 0.7, text: "odd kind" }, { at: 1, text: "ok" }, { at: 3, text: "line" }]);
    expect(loaded.doneSteps).toEqual([{ at: 4, text: "done" }, { at: 6, text: "also", result: "fine" }]);
    expect(loaded.plan).toEqual([{ text: "a", status: "in_progress" }, { text: "b", status: "pending" }]);
    expect(loaded.transitions.map((x) => x.event)).toEqual(events);
  });
});

describe("SubsessionService: interrupting a task's turn (task_message interrupt)", () => {
  /** A turn that waits until stopTurn stops it, then ends stopped (as the SDK interrupt does). */
  function stoppable(h: Harness): { started: Promise<void> } {
    let started!: () => void;
    const startedP = new Promise<void>((r) => { started = r; });
    let stop!: () => void;
    const stoppedP = new Promise<void>((r) => { stop = r; });
    h.onStopTurn = () => { stop(); return true; };
    let n = 0;
    h.onTurn = async (turn, hh) => {
      n += 1;
      if (n === 1) {
        hh.service.noteToolUse(turn.key);
        started();
        await stoppedP;
        return { ok: false, stopped: true };
      }
      hh.service.noteToolUse(turn.key);
      hh.service.finish(turn.key, "done its new way");
      return { ok: true };
    };
    return { started: startedP };
  }

  it("stops the turn in flight; the next turn carries the message with what the stopped one held, with no pause or failure", async () => {
    const h = harness();
    const { started } = stoppable(h);
    h.service.start();
    const t = spawn(h);
    await started;
    expect(h.store.get(t.id)?.status).toBe("active");
    const out = h.service.relay(t.id, "change course: use the other API", { interrupt: true });
    expect(out).toMatchObject({ ok: true, interrupted: true });
    expect(h.turnStops).toEqual([t.sessionKey]);
    await flush();
    expect(h.turns).toHaveLength(2);
    // The message, and what the stopped turn was carrying (its start), go out again.
    expect(h.turns[1].prompt).toContain("| change course: use the other API");
    expect(h.turns[1].prompt).toContain("Do the thing.");
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ status: "finished", report: "done its new way", failStreak: 0 });
    expect(record.pausedBy).toBeUndefined();
    expect(record.lastFailure).toBeUndefined();
    expect(record.transitions.map((x) => x.event)).not.toContain("stuck");
    // Only stopped, never closed: the owner was not told anything went wrong.
    expect(h.stopped).toEqual([]);
    expect(noticeNotes(h)).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("the default waits for the turn to end: no stop", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let n = 0;
    h.onTurn = async (turn, hh) => {
      n += 1;
      hh.service.noteToolUse(turn.key);
      if (n === 1) await gate; else hh.service.finish(turn.key, "ok");
      return { ok: true };
    };
    h.service.start();
    const t = spawn(h);
    await flush();
    const out = h.service.relay(t.id, "also do this");
    expect(out.ok).toBe(true);
    expect(out.interrupted).toBeUndefined();
    release();
    await flush();
    expect(h.turnStops).toEqual([]);
    expect(h.turns[1].prompt).toContain("| also do this");
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("with no turn running there is nothing to stop: the message just waits for its turn", async () => {
    const h = harness({}, working());
    h.service.start();
    const t = spawn(h);
    h.cron.set(t.sessionKey, 1); // its check-back: it waits on something external after its turn
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    h.onTurn = working((turn, hh) => hh.service.finish(turn.key, "ok"));
    const out = h.service.relay(t.id, "check the logs too", { interrupt: true });
    expect(out).toMatchObject({ ok: true, interrupted: false });
    expect(h.turnStops).toEqual([]);
    await flush();
    expect(h.turns.at(-1)?.prompt).toContain("| check the logs too");
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("a stop that finds the turn already over changes nothing: that turn's result stands", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let n = 0;
    h.onStopTurn = () => false;
    h.onTurn = async (turn, hh) => {
      n += 1;
      hh.service.noteToolUse(turn.key);
      if (n === 1) await gate; else hh.service.finish(turn.key, "ok");
      return { ok: true };
    };
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.service.relay(t.id, "one more", { interrupt: true })).toMatchObject({ ok: true, interrupted: true });
    await flush();
    release();
    await flush();
    expect(h.turnStops).toEqual([t.sessionKey]);
    // The first turn completed as usual (its start delivered); the message got the next one.
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", startDelivered: true, failStreak: 0 });
    expect(h.turns[1].prompt).toContain("| one more");
    expect(h.turns[1].prompt).not.toContain("subsession-redelivery");
  });

  it.each([
    ["found nothing (the owner's stop got there first)", "nothing-running"],
    ["could not stop the turn (the CLI kept it)", "still-running"],
  ] as const)("a stop the interrupt did not make is not read as one (%s): it counts as a stopped turn, and the message still gets its turn", async (_name, answer) => {
    const h = harness();
    let stop!: () => void;
    const stoppedP = new Promise<void>((r) => { stop = r; });
    h.onStopTurn = () => answer;
    let failStreakSeen: number | undefined;
    let n = 0;
    h.onTurn = async (turn, hh) => {
      n += 1;
      hh.service.noteToolUse(turn.key);
      if (n === 1) { await stoppedP; return { ok: false, stopped: true }; }
      failStreakSeen = hh.store.get("s1")?.failStreak;
      hh.service.finish(turn.key, "ok");
      return { ok: true };
    };
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "go another way", { interrupt: true });
    await flush();
    stop();
    await flush();
    // Input that arrived during a stopped turn gets a turn first, as for any stop.
    expect(h.turns[1].prompt).toContain("| go another way");
    expect(failStreakSeen).toBe(1);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });
});
