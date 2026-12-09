import { mkdtempSync, rmSync } from "node:fs";
import { forgetTable, loseTableToBackup, readTableFile, writeTableFile } from "./helpers/subsession-table.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SubsessionConfig } from "../src/config.js";
import { flush, said, spawnTask, subsessionHarness, type SubsessionHarness, type Turn, type TurnHandler } from "./helpers/subsession-harness.js";
import { BACKGROUND_WAIT_MAX_MS, MESSAGE_NOTE_MARKER, BACKGROUND_WAIT_REASON, CRON_RECHECK_MS, ENDED_KEEP_MS, EXTERNAL_WAIT_CHECK_MS, FINISHED_KEEP_MS, MAX_FINISH_REFUSALS, MAX_INTERRUPT_STREAK, REGISTRY_RECHECK_MS, REPORT_RETRY_MAX, REPORT_RETRY_MS, SETTLE_RETRY_MS, validateTaskModel, type SubsessionServiceDeps, type TaskTurnOutcome } from "../src/agent/subsessions/service.js";
import { formatOwnerMessageEvent } from "../src/agent/subsessions/prompt.js";
import { QUOTA_PASS_FALLBACK_MS, PENDING_INPUT_MAX, PENDING_INPUT_OWNER_RESERVE, DONE_STEPS_KEEP, PLAN_MAX_STEPS, PLAN_STEP_MAX, UPDATES_KEEP, appendInput, HARNESS } from "../src/agent/subsessions/types.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";

type Harness = SubsessionHarness;

let dir = "";
let path = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-subsvc-"));
  path = join(dir, "subsessions.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function harness(cfg: Partial<SubsessionConfig> = {}, onTurn: TurnHandler = () => ({ ok: true }), deps?: Partial<SubsessionServiceDeps>): Harness {
  return subsessionHarness({ path, cfg: { ownerMessages: "via-main", ...cfg }, onTurn, deps });
}

/** A turn that makes progress (a tool call) and then does `then`. */
function working(then?: (turn: Turn, h: Harness) => void): TurnHandler {
  return (turn, h) => {
    h.service.noteToolUse(turn.key);
    then?.(turn, h);
    return { ok: true };
  };
}

const spawn = (h: Harness, title = "Fix the bug", parentKey = "dm:owner") => spawnTask(h, { parentKey, title, brief: "Do the thing.", quote: ["please fix it"] });

/** A harness notice about a task, handed to the owning session as a pinned note (ownerMessages "via-main"). */
const isNoticeNote = (n: string) => n.includes(MESSAGE_NOTE_MARKER) && /name="[^"]*:notice:/.test(n);
/** The notices `key`'s session was handed (via-main: pinned notes there, never the chat). */
const noticeNotes = (h: Harness, key = "dm:owner") => (h.notes.get(key) ?? []).filter(isNoticeNote);
/** A task's own words handed to `key`'s session (task_reply, task_ask). */
const messageNotes = (h: Harness, key = "dm:owner") => (h.notes.get(key) ?? []).filter((n) => n.includes(MESSAGE_NOTE_MARKER) && !isNoticeNote(n));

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
    expect(h.wakes).toEqual(["dm:owner"]);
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
    expect((h.service as unknown as { tally: Map<string, unknown> }).tally.has("s99")).toBe(false);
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

  it("the owner's words relayed to a task a note already queued start it past the slot cap", async () => {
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
    expect(h.service.relay(waiter.id, "check now please", said("check now please")).ok).toBe(true);
    await flush();
    expect(h.turns.length).toBeGreaterThan(turns);
    expect(h.turns.at(-1)?.prompt).toContain("check now please");
    expect(h.turns.at(-1)?.prompt).toContain("any news?");
  });

  it("a relay with the owner's words whose start failed is started past the slot cap by the scheduler's next run", async () => {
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
    const svc = h.service as unknown as { startTask: (id: string, why: string) => boolean; schedule: () => void };
    const real = svc.startTask.bind(h.service);
    const spy = vi.spyOn(svc, "startTask").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(h.service.relay(waiter.id, "check now please", said("check now please")).ok).toBe(true);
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
    h.service.relay(done.id, "the owner says go", said("go"));
    await flush();
    expect(h.turns.length).toBe(before + 1);
    expect(h.turns.at(-1)?.key).toBe(done.sessionKey);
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
    h.service.relay(done.id, "the owner says go", said("go"));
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
      h.service.relay(t.id, "go on", said("go on"));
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

  it("a relay with the owner's words wakes a task waiting for the owner, past the slot cap; a note alone is held", async () => {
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
    expect(h.service.relay(t.id, "keep going")).toMatchObject({ ok: true, changed: false, held: "paused" });
    await flush();
    expect(h.turns).toHaveLength(turns);
    expect(h.store.get(t.id)?.waitingOn).toBe("owner");
    h.service.relay(t.id, "go ahead", said("yes, go ahead"));
    await flush();
    expect(h.turns.at(-1)?.prompt).toContain("go ahead");
    expect(h.turns.at(-1)?.prompt).toContain("keep going");
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("a note held for a paused task reaches it with the owner's own /s message", async () => {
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
    h.store.update(t.id, (r) => { r.pausedBy = { kind: "stopped_by_owner" }; });
    expect(h.service.relay(t.id, "the plan changed: use v2")).toMatchObject({ held: "paused" });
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

  it("compacts with a bare /compact when the context is over the limit, then reminds the task", async () => {
    let n = 0;
    const h = harness({ maxContextTokens: 1000 }, (turn, hh) => {
      n += 1;
      if (turn.bare) { hh.context.set(turn.key, { used: 100, estimated: false }); return { ok: true }; }
      hh.service.noteToolUse(turn.key);
      if (n === 1) hh.context.set(turn.key, { used: 5000, estimated: false });
      else hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns[1]).toMatchObject({ bare: true });
    expect(h.turns[1].prompt.startsWith("/compact ")).toBe(true);
    expect(h.turns[2].prompt).toContain('type="subsession-record"');
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", compactPending: false, postCompactReminder: false });
  });

  it("does not wake a finished task just to compact it", async () => {
    const h = harness({ maxContextTokens: 1000 }, working((turn, hh) => {
      hh.context.set(turn.key, { used: 5000, estimated: false });
      hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
  });

  it("does not compact on an estimated context reading", async () => {
    const h = harness({ maxContextTokens: 1000 }, working((turn, hh) => {
      hh.context.set(turn.key, { used: 5000, estimated: true });
      hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(h.turns.some((t) => t.bare)).toBe(false);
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
    h.service.relay(t.id, "try again", said("try again"));
    await flush();
    expect(h.turns[2].prompt).toContain('type="subsession-start"');
  });

  describe("a query timeout (s58, s62)", () => {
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
    h.service.relay(t.id, "what is the status?", said("yes"));
    await flush();
    // Turn 2's answer was lost (its note could not be saved): the relay stayed and turn 3 got it again.
    expect(h.turns).toHaveLength(3);
    expect(h.turns[2].prompt).toContain("what is the status?");
    expect(h.turns[2].prompt).toContain('name="answer"');
    const answers = messageNotes(h).filter((n) => n.includes("answer "));
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain("answer 3");
    expect(h.store.get(t.id)!.sent.map((m) => m.text)).toEqual(["answer 3"]);
    expect(h.sent).toEqual([]);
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
    expect(h.sent).toEqual([]);
    expect(h.service.list("dm:owner")).toEqual([]);
    expect(h.service.parentKeyOf(t.sessionKey)).toBe("telegram:-100123");
  });
});

describe("SubsessionService: inputs are never lost", () => {
  // The report fallback without queuePendingNoteWith (note first, then the delivered
  // mark as its own write): production always supplies it since #710, so only a
  // pending note left undelivered by an older Tomo still reaches markReportDelivered
  // and markOwed. The transactional path is in subsessions-report-tx.test.ts.
  const legacyReportPath = { queuePendingNoteWith: undefined };

  it("keeps a turn's inputs on the record until it completes, and redelivers them after a crash", async () => {
    // Process 1: the turn carrying the message never ends (the daemon dies under it).
    const h = harness({}, (turn, hh) => {
      if (turn.prompt.includes("note this")) return new Promise(() => {});
      hh.cron.set(turn.key, 1);
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("waiting");
    h.service.relay(t.id, "note this");
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "active", seenThrough: 0 });
    expect(h.store.get(t.id)?.pendingInput[0].text).toContain("note this");
    // Process 2: same files, fresh service.
    const h2 = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    h2.sdk.add(t.sessionKey);
    h2.registry.add(t.sessionKey);
    h2.service.start();
    await flush();
    const resumed = h2.turns[0].prompt;
    expect(resumed).toContain('type="subsession-resume"');
    expect(resumed).toContain('type="subsession-redelivery"');
    expect(resumed).toContain("note this");
    expect(h2.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
  });

  it("refuses input past the cap instead of dropping the oldest, and tells the owner about a dropped check-back", async () => {
    const h = harness({ maxRunning: 1 }, () => new Promise(() => {}));
    h.service.start();
    spawn(h, "busy");
    const t = spawn(h, "queued");
    await flush();
    for (let i = 0; i < PENDING_INPUT_MAX; i++) expect(h.service.relay(t.id, `m${i}`).ok).toBe(true);
    const refused = h.service.relay(t.id, "one too many");
    expect(refused).toMatchObject({ ok: false });
    expect(refused.ok ? undefined : refused.refused).toBeTruthy();
    expect(h.service.onCronFire(t.sessionKey, "check")).toBe(false);
    const pending = h.store.get(t.id)!.pendingInput;
    expect(pending).toHaveLength(PENDING_INPUT_MAX);
    expect(pending[0].text).toContain("m0");
    expect(noticeNotes(h).at(-1)).toContain("check-back was dropped");
    expect(h.notices).toEqual([]);
  });

  it("gives input that arrived during a turn its own turn before waiting on a check-back", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 1) {
        hh.cron.set(turn.key, 1);
        hh.service.relay("s1", "arrived mid-turn"); // the driver is busy: it is only persisted
      }
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1].prompt).toContain("arrived mid-turn");
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external", pendingInput: [] });
  });

  it("does not wait while input lands between the end of a turn and the wait (guarded under the lock)", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => { n += 1; if (n === 1) hh.cron.set(turn.key, 1); }));
    let landed = false;
    h.onCronCount = () => {
      if (landed || n !== 1) return;
      landed = true;
      h.service.relay("s1", "landed in the window");
    };
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns.some((x) => x.prompt.includes("landed in the window"))).toBe(true);
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
  });

  it("parks on an unreadable cron store rather than auto-continuing, and does not call the check-back lost", async () => {
    const h = harness({}, working());
    h.cronUnknown = true;
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    // A fresh start with the store still unreadable: not woken as "lost".
    const h2 = harness({}, working());
    h2.cronUnknown = true;
    h2.sdk.add(t.sessionKey);
    h2.service.start();
    await flush();
    expect(h2.turns).toHaveLength(0);
    expect(h2.store.get(t.id)?.status).toBe("waiting");
  });

  it("retries marking a report delivered when that write fails, so a restart does not deliver it again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "the result")), legacyReportPath);
      // The write right after the report's wake (marking it delivered) fails once.
      const update = h.store.update.bind(h.store);
      let fail = 1;
      vi.spyOn(h.store, "update").mockImplementation((id, fn) => {
        if (h.wakes.length === 1 && fail > 0) { fail -= 1; throw new Error("disk full"); }
        return update(id, fn);
      });
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(fail).toBe(0);
      expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportDelivered: false });
      vi.advanceTimersByTime(REPORT_RETRY_MS);
      expect(h.store.get(t.id)?.reportDelivered).toBe(true);
      // The mark alone was tried again: one note, one wake.
      expect(h.notes.get("dm:owner")?.filter((n) => n.includes('type="subsession-report"'))).toHaveLength(1);
      expect(h.wakes).toEqual(["dm:owner"]);
      h.service.stop();
      // The owning session read the note; a restart has nothing to deliver again.
      const h2 = harness();
      h2.service.start();
      await flush();
      expect(h2.notes.get("dm:owner") ?? []).toEqual([]);
      expect(h2.wakes).toEqual([]);
      h2.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second task_finish while the first report's mark is still owed does not note the first report again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
    for (const exhausted of [false, true]) {
      let n = 0;
      const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, `report ${++n}`)), legacyReportPath);
      const update = h.store.update.bind(h.store);
      // The mark fails once, or through every retry (the service gives up on it).
      let fail = exhausted ? REPORT_RETRY_MAX + 1 : 1;
      vi.spyOn(h.store, "update").mockImplementation((id, fn) => {
        // Only the write that marks the report delivered fails.
        const probe = { reportSeq: 1, reportDelivered: false } as SubsessionRecord;
        try { fn(probe); } catch { /* another update, which needs a whole record */ }
        if (probe.reportDelivered && fail > 0) { fail -= 1; throw new Error("disk full"); }
        return update(id, fn);
      });
      h.service.start();
      const t = spawn(h);
      await flush();
      if (exhausted) vi.advanceTimersByTime(REPORT_RETRY_MS * REPORT_RETRY_MAX);
      expect(fail).toBe(0);
      expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportDelivered: false, reportSeq: 1 });
      // The owning session read report 1's note; before the mark's retry, the owner writes and the task finishes again.
      h.notes.set("dm:owner", []);
      h.onTurn = async (turn, hh) => { hh.service.noteToolUse(turn.key); hh.service.reopen(turn.key); hh.service.finish(turn.key, "report 2"); return { ok: true }; };
      expect(h.service.ownerMessage("dm:owner", t.id, "one more thing")).toMatchObject({ ok: true });
      await flush();
      expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportSeq: 2, reportDelivered: true });
      const reports = (h.notes.get("dm:owner") ?? []).filter((x) => x.includes('type="subsession-report"'));
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain(`name="${t.id}#2"`);
      expect(h.store.get(t.id)?.earlierReports).toBeUndefined();
      // The old retry is gone with the new delivery: nothing marks or delivers later.
      vi.advanceTimersByTime(REPORT_RETRY_MS * 2);
      expect((h.notes.get("dm:owner") ?? []).filter((x) => x.includes('type="subsession-report"'))).toHaveLength(1);
      h.service.stop();
      vi.restoreAllMocks();
      forgetTable(path);
    }
    } finally {
      vi.useRealTimers();
    }
  });

  it("looks at a task parked on an unreadable cron store again, in-process, and wakes it when no job exists", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let calls = 0;
      const h = harness({}, working((turn, hh) => { calls += 1; if (calls > 1) hh.service.finish(turn.key, "ok"); }));
      h.cronUnknown = true;
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
      // Still unreadable at the first look: stays parked, looked at again.
      vi.advanceTimersByTime(CRON_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(1);
      h.cronUnknown = false; // readable now, and the job was never saved
      vi.advanceTimersByTime(CRON_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(2);
      expect(h.turns[1].prompt).toContain("check-back is missing");
      expect(h.store.get(t.id)?.status).toBe("finished");
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a parked task alone when the check-back job turns out to exist", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working());
      h.cronUnknown = true;
      h.service.start();
      const t = spawn(h);
      await flush();
      h.cronUnknown = false;
      h.cron.set(t.sessionKey, 1);
      vi.advanceTimersByTime(CRON_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(1);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("waiting on its own background work", () => {
    const timers = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const;

    it("waits for the report instead of being continued into the no-progress pause, and the report wakes it", async () => {
      let calls = 0;
      const h = harness({}, (turn, hh) => {
        calls += 1;
        // Turn 1 starts a background subagent and ends its turn, as told.
        if (calls === 1) { hh.service.noteToolUse(turn.key); hh.background.add(turn.key); }
        if (calls === 2) { hh.service.noteToolUse(turn.key); hh.service.finish(turn.key, "done"); }
        return { ok: true };
      });
      h.service.start();
      const t = spawn(h);
      await flush();
      // One turn: no "continue" turns that could only poll (and three of
      // them used to pause the task as stuck while its work ran).
      expect(h.turns).toHaveLength(1);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external", turnsWithoutProgress: 0 });
      expect(h.service.backgroundRunning(h.store.get(t.id)!)).toBe(true);
      expect(noticeNotes(h)).toEqual([]);
      expect(h.notices).toEqual([]);
      // The subagent reports back: the task is woken through the scheduler.
      h.background.delete(t.sessionKey);
      h.service.onBackgroundReport(t.sessionKey);
      await flush();
      expect(h.turns).toHaveLength(2);
      expect(h.turns[1].prompt).toContain("reported back");
      expect(h.store.get(t.id)?.status).toBe("finished");
    });

    it("is woken when its background work is gone without a report, and left alone while it runs", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        let calls = 0;
        const h = harness({}, (turn, hh) => {
          calls += 1;
          hh.service.noteToolUse(turn.key);
          if (calls === 1) hh.background.add(turn.key);
          else hh.service.finish(turn.key, "ok");
          return { ok: true };
        });
        h.service.start();
        const t = spawn(h);
        await flush();
        vi.advanceTimersByTime(3 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(1);
        expect(h.store.get(t.id)?.status).toBe("waiting");
        // Its report never came (it landed while the turn was ending).
        h.background.delete(t.sessionKey);
        vi.advanceTimersByTime(EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(2);
        expect(h.turns[1].prompt).toContain("no longer running");
        expect(h.store.get(t.id)?.status).toBe("finished");
        h.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("gets a turn once an hour while background work never ends (a server left running)", async () => {
      vi.useFakeTimers({ toFake: [...timers, "Date"] });
      try {
        let calls = 0;
        const h = harness({}, (turn, hh) => {
          calls += 1;
          hh.service.noteToolUse(turn.key);
          if (calls === 1) hh.background.add(turn.key);
          return { ok: true };
        });
        h.service.start();
        const t = spawn(h);
        await flush();
        vi.advanceTimersByTime(BACKGROUND_WAIT_MAX_MS - EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(1);
        vi.advanceTimersByTime(2 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(2);
        expect(h.turns[1].prompt).toContain("running for an hour");
        // Still running: back to waiting on it, for another hour.
        expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external", waitingReason: BACKGROUND_WAIT_REASON });
        h.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is woken after a restart, which ended its background work", async () => {
      const h0 = harness({}, (turn, hh) => { hh.service.noteToolUse(turn.key); hh.background.add(turn.key); return { ok: true }; });
      h0.service.start();
      const t = spawn(h0);
      await flush();
      expect(h0.store.get(t.id)?.status).toBe("waiting");
      h0.service.stop();
      const h1 = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      h1.registry.add(t.sessionKey); h1.sdk.add(t.sessionKey);
      h1.service.start();
      await flush();
      expect(h1.turns).toHaveLength(1);
      expect(h1.turns[0].prompt).toContain("no longer running");
    });
  });

  describe("a check-back that goes away while Tomo runs", () => {
    const timers = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const;
    /** First turn schedules a check-back and waits on it; any later turn finishes. */
    const parkThenFinish = () => {
      let calls = 0;
      return working((turn, hh) => {
        calls += 1;
        if (calls === 1) hh.cron.set(turn.key, 1);
        else hh.service.finish(turn.key, "ok");
      });
    };

    it("wakes a task whose job was disabled or removed mid-run, within the check interval", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        const h = harness({}, parkThenFinish());
        h.service.start();
        const t = spawn(h);
        await flush();
        expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
        // The one-shot was disabled (an interrupt, retries used up) or removed by hand.
        h.cron.set(t.sessionKey, 0);
        vi.advanceTimersByTime(EXTERNAL_WAIT_CHECK_MS - 1);
        await flush();
        expect(h.turns).toHaveLength(1);
        vi.advanceTimersByTime(1);
        await flush();
        expect(h.turns).toHaveLength(2);
        expect(h.turns[1].prompt).toContain("check-back is missing");
        expect(h.store.get(t.id)?.status).toBe("finished");
        h.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves a task alone while its job is still there", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        const h = harness({}, parkThenFinish());
        h.service.start();
        const t = spawn(h);
        await flush();
        vi.advanceTimersByTime(3 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(1);
        expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external", pendingInput: [] });
        h.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops looking once the service stops", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        const h = harness({}, parkThenFinish());
        h.service.start();
        const t = spawn(h);
        await flush();
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        h.service.stop();
        // Every interval and timeout the service armed is gone, not just skipped.
        expect(vi.getTimerCount()).toBe(0);
        h.cron.set(t.sessionKey, 0);
        vi.advanceTimersByTime(2 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(1);
        expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("withdraws the task's restart claim when the restart was not launched", () => {
    const h = harness();
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.service.onRestartClaimed(t.sessionKey);
    expect(h.store.get(t.id)?.restartRequested).toBe(true);
    h.service.onRestartClaimFailed(t.sessionKey);
    expect(h.store.get(t.id)?.restartRequested).toBe(false);
  });
});

describe("SubsessionService start: restart recovery and reconcile", () => {
  function seed(h: Harness, state: "active" | "waiting-external" | "finished", patch?: (s: SubsessionStore, id: string) => void): string {
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.transition(t.id, "start");
    h.store.update(t.id, (r) => { r.startDelivered = true; });
    h.registry.add(t.sessionKey);
    h.sdk.add(t.sessionKey);
    if (state === "waiting-external") h.store.transition(t.id, "wait_external");
    if (state === "finished") h.store.transition(t.id, "finish", { patch: (r) => { r.report = "R"; } });
    patch?.(h.store, t.id);
    return t.id;
  }

  it("resumes an active task through the scheduler with a resume event", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    const id = seed(h, "active");
    h.service.start();
    await flush();
    expect(h.turns[0].prompt).toContain('type="subsession-resume"');
    expect(h.store.get(id)!.transitions.map((x) => x.event)).toEqual(["spawn", "start", "restart", "start", "finish"]);
    expect(h.store.get(id)).toMatchObject({ resumeNeeded: false, interruptStreak: 0 });
  });

  it("does not resume a task that restarted Tomo itself", async () => {
    const h = harness();
    const id = seed(h, "active", (s, i) => s.update(i, (r) => { r.restartRequested = true; }));
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(id)).toMatchObject({ status: "waiting", waitingOn: "owner", restartRequested: false });
    expect(noticeNotes(h)).toHaveLength(1);
    expect(noticeNotes(h)[0]).toContain("(kind: self_restart)");
    expect(h.notices).toEqual([]);
  });

  it("fails a task interrupted too many times in a row", async () => {
    const h = harness();
    const id = seed(h, "active", (s, i) => s.update(i, (r) => { r.interruptStreak = MAX_INTERRUPT_STREAK; }));
    h.service.start();
    await flush();
    expect(h.store.get(id)?.status).toBe("failed");
    expect(h.turns).toHaveLength(0);
  });

  it("fails a started task whose SDK session is gone, rather than starting it over", async () => {
    const h = harness();
    const id = seed(h, "waiting-external");
    h.cron.set(`task:${id}`, 1);
    h.sdk.clear();
    h.service.start();
    await flush();
    expect(h.store.get(id)?.status).toBe("failed");
    expect(h.turns).toHaveLength(0);
  });

  it("starts over, with both the start event and the resume warning, a task cut short before its first turn completed", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.transition(t.id, "start"); // persisted; the daemon died before the SDK session existed
    h.service.start();
    await flush();
    expect(h.store.get(t.id)?.transitions.map((x) => x.event)).toContain("restart");
    expect(h.turns[0].prompt).toContain('type="subsession-start"');
    expect(h.turns[0].prompt).toContain('type="subsession-resume"');
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", startDelivered: true, resumeNeeded: false });
    expect(h.registry.has(t.sessionKey)).toBe(true);
  });

  it("writes nothing to the table between taking a slot and running the turn", async () => {
    let atTurn = "";
    let afterStart = "";
    const h = harness({}, (turn, hh) => { atTurn = JSON.stringify(readTableFile(path)); hh.service.finish(turn.key, "ok"); return { ok: true }; });
    h.service.start();
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.service.relay(t.id, "an input");
    const realKick = h.store.transition.bind(h.store);
    h.store.transition = ((id, event, opts) => {
      const out = realKick(id, event, opts);
      if (event === "start") afterStart = JSON.stringify(readTableFile(path));
      return out;
    }) as typeof h.store.transition;
    h.service.schedule();
    await flush();
    expect(afterStart).not.toBe("");
    expect(atTurn).toBe(afterStart);
  });

  it("resumes a task that asked the owner during a turn a crash cut short, with that turn's input", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    const id = seed(h, "active", (s, i) => {
      s.update(i, (r) => { appendInput(r, "the owner's message", HARNESS); });
      s.transition(i, "ask"); // task_ask ran; the turn never settled
    });
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0].prompt).toContain("the owner's message");
    expect(h.turns[0].prompt).toContain('type="subsession-resume"');
    expect(h.store.get(id)).toMatchObject({ status: "finished", pendingInput: [] });
    expect(h.turns[0].prompt).toContain('type="subsession-redelivery"');
  });

  it("resumes a task that asked the owner during a first turn a crash cut short", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.transition(t.id, "start");
    h.store.transition(t.id, "ask");
    h.registry.add(t.sessionKey);
    h.sdk.add(t.sessionKey);
    h.service.start();
    await flush();
    expect(h.turns[0].prompt).toContain('type="subsession-start"');
    expect(h.turns[0].prompt).toContain('type="subsession-resume"');
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("keeps a task that asked the owner waiting across a restart when that turn then failed or was stopped: a restart is not the owner", async () => {
    for (const end of [{ ok: false, stopped: true }, { ok: false, failure: { detail: "API error" } }] as TaskTurnOutcome[]) {
      const h = harness({}, async (turn, hh) => {
        if (hh.turns.length > 1) { hh.service.noteToolUse(turn.key); hh.service.finish(turn.key, "ok"); return { ok: true }; }
        await hh.service.ask(turn.key, "which one?");
        return end;
      });
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", startDelivered: false });
      expect(h.turns).toHaveLength(1);
      h.service.stop();
      // The process restarts: the wait stands, and no turn runs.
      const h2 = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      h2.registry.add(t.sessionKey);
      h2.sdk.add(t.sessionKey);
      h2.service.start();
      await flush();
      expect(h2.turns).toHaveLength(0);
      expect(h2.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
      // The owner's answer wakes it, with the start it never completed.
      expect(h2.service.ownerMessage("dm:owner", t.id, "the second one")).toMatchObject({ ok: true });
      await flush();
      expect(h2.turns).toHaveLength(1);
      expect(h2.turns[0].prompt).toContain("the second one");
      expect(h2.turns[0].prompt).toContain('type="subsession-start"');
      expect(h2.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
      h2.service.stop();
      forgetTable(path);
    }
  });

  it("leaves a task that asked the owner in a completed turn waiting", async () => {
    const h = harness();
    const id = seed(h, "active", (s, i) => s.transition(i, "ask"));
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
  });

  it("wakes the owning session again at start for a delivered report whose note is still unread", () => {
    const h = harness();
    seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    h.notes.set("dm:owner", ['<tomo-event type="subsession-report" name="s1#1" ts="x">R</tomo-event>']);
    h.service.start();
    expect(h.wakes).toEqual(["dm:owner"]);
    expect(h.notes.get("dm:owner")).toHaveLength(1);
  });

  it("does not wake for a delivered report the owning session already read", () => {
    const h = harness();
    seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    h.service.start();
    expect(h.wakes).toEqual([]);
  });

  it("never unlinks orphans of a table recovered from an older backup, on this start or the next", async () => {
    const h0 = harness();
    seed(h0, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    loseTableToBackup(path, "{broken"); // the backup: s1 only // the primary, which also knew s2, is lost
    const registry = new Set(["task:s1", "task:s2"]);
    const startAgain = async (): Promise<Harness> => {
      const h = harness();
      for (const k of registry) { h.registry.add(k); h.sdk.add(k); }
      h.service.start();
      await flush();
      return h;
    };
    const h1 = await startAgain();
    expect(h1.unlinked).toEqual([]);
    expect(h1.notices.filter((n) => n.to === "owner")).toHaveLength(1);
    expect(h1.store.read().untrusted).toMatchObject({ reason: "recovered" });
    // The next start reads a clean-looking table: the mark is what keeps it safe.
    const h2 = await startAgain();
    expect(h2.store.state()).toBe("ok");
    expect(h2.unlinked).toEqual([]);
    expect(h2.notices.filter((n) => n.to === "owner")).toHaveLength(0);
    expect(h2.service.spawn("dm:owner", { title: "x", brief: "y" })).toMatchObject({ ok: true, record: { id: "s3" } });
    const h3 = await startAgain();
    expect(h3.unlinked).toEqual([]);
    // The owner checked it: the conversation the backup did not know is let
    // go, its id stays given out, and later starts are quiet.
    expect(h3.service.trust()).toEqual({ ok: true, unlinked: 1, failed: 0 });
    expect(h3.unlinked).toEqual(["task:s2"]);
    registry.delete("task:s2");
    const h4 = await startAgain();
    expect(h4.notices.filter((n) => n.to === "owner")).toHaveLength(0);
    expect(h4.store.read().untrusted).toBeUndefined();
    expect(h4.service.spawn("dm:owner", { title: "x", brief: "y" })).toMatchObject({ ok: true, record: { id: "s4" } });
  });

  it("keeps the recovered mark when restart recovery writes the table before reconcile", async () => {
    const h0 = harness();
    seed(h0, "active", (s, i) => s.update(i, (r) => { appendInput(r, "m", HARNESS); }));
    loseTableToBackup(path, "");
    const h1 = harness(undefined, () => new Promise(() => {}));
    h1.registry.add("task:s1"); h1.sdk.add("task:s1"); h1.registry.add("task:s2");
    h1.service.start();
    expect(h1.unlinked).toEqual([]);
    const h2 = harness(undefined, () => new Promise(() => {}));
    h2.registry.add("task:s1"); h2.sdk.add("task:s1"); h2.registry.add("task:s2");
    h2.service.start();
    expect(h2.unlinked).toEqual([]);
    expect(h2.store.read().untrusted).toBeDefined();
  });

  it("keeps the mark even once the registry holds no task the table does not know: only the owner's /s trust ends it", () => {
    const h0 = harness();
    seed(h0, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    h0.store.markUntrusted("lost");
    const h = harness();
    h.registry.add("task:s1"); h.sdk.add("task:s1");
    h.service.start();
    // A registry that reads as having nothing unknown proves nothing (a
    // missing registry file reads as empty): the mark stays.
    expect(h.store.read().untrusted).toBeDefined();
    expect(h.service.untrusted()).toBe(true);
    expect(h.service.trust()).toEqual({ ok: true, unlinked: 0, failed: 0 });
    expect(h.store.read().untrusted).toBeUndefined();
    expect(h.service.untrusted()).toBe(false);
    expect(h.service.trust()).toEqual({ ok: false, reason: "nothing" });
  });

  it("keeps a new task off the ids of task conversations the lost table no longer knows", () => {
    const h = harness();
    h.registry.add("task:s3");
    h.service.start();
    expect(h.service.spawn("dm:owner", { title: "x", brief: "y" })).toMatchObject({ ok: true, record: { id: "s4" } });
  });

  it("wakes a task waiting on a check-back job that was lost", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    const id = seed(h, "waiting-external");
    h.service.start();
    await flush();
    expect(h.turns[0].prompt).toContain("check-back is missing");
    expect(h.store.get(id)?.status).toBe("finished");
  });

  it("gives the continue for a lost check-back the harness's origin", async () => {
    const h = harness({}, () => new Promise(() => {}));
    const id = seed(h, "waiting-external");
    h.service.start();
    await flush();
    const inputs = h.store.get(id)!.pendingInput;
    expect(inputs.map((i) => i.text).join()).toContain("check-back is missing");
    expect(inputs.map((i) => i.from)).toEqual(["harness"]);
  });

  it("redelivers a report that never reached the owning session, once", async () => {
    const h = harness();
    const id = seed(h, "finished");
    h.service.start();
    expect(h.store.get(id)?.reportDelivered).toBe(true);
    expect(h.notes.get("dm:owner")?.filter((n) => n.includes('type="subsession-report"'))).toHaveLength(1);
  });

  it("unlinks registry task entries the table does not know, only when the table read cleanly and holds tasks", () => {
    const h = harness();
    seed(h, "finished");
    h.registry.add("task:s99");
    h.service.start();
    expect(h.unlinked).toEqual(["task:s99"]);
  });

  it("unlinks nothing when the table is empty next to task entries in the registry", () => {
    const h = harness();
    h.registry.add("task:s1");
    h.service.start();
    expect(h.unlinked).toEqual([]);
    expect(h.notices).toHaveLength(1);
  });

  it("stays off and unlinks nothing when the table is unreadable", () => {
    writeTableFile(path, { version: 1, nextId: 2, tasks: [{ id: "s1", status: "bogus" }] });
    const h = harness();
    h.registry.add("task:s1");
    h.service.start();
    expect(h.service.available()).toBe(false);
    expect(h.unlinked).toEqual([]);
    expect(h.service.spawn("dm:owner", { title: "x", brief: "y" }).ok).toBe(false);
    expect(h.notices).toHaveLength(1);
  });

  it("archives a finished task after 7 days and unlinks it", () => {
    const h = harness();
    const id = seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; r.endedAt = Date.now() - 8 * 24 * 3600 * 1000; }));
    h.service.start();
    expect(h.store.get(id)?.status).toBe("archived");
    expect(h.unlinked).toEqual([`task:${id}`]);
  });
});

describe("SubsessionService: append-only inputs and one recovery phase", () => {
  /** What recovery decides, without timestamps. */
  function snapshot(store: SubsessionStore) {
    return store.list().map((t) => ({
      id: t.id, status: t.status, waitingOn: t.waitingOn, resumeNeeded: t.resumeNeeded,
      interruptStreak: t.interruptStreak, seenThrough: t.seenThrough, heldThrough: t.heldThrough,
      pendingInput: t.pendingInput, events: t.transitions.map((x) => x.event),
    }));
  }

  /** s1 active with an input, s2 waiting(owner) after task_ask in a turn cut short, s3 waiting(owner) paused with its input held. */
  function seedThree(h: Harness): void {
    for (let i = 0; i < 3; i++) {
      const t = h.store.create({ parentKey: "dm:owner", title: `t${i}`, brief: "b" });
      h.store.transition(t.id, "start");
      h.store.update(t.id, (r) => { r.startDelivered = true; appendInput(r, `input of ${t.id}`, HARNESS); });
      h.registry.add(t.sessionKey);
      h.sdk.add(t.sessionKey);
    }
    h.store.transition("s2", "ask");
    h.store.transition("s3", "stuck", { patch: (r) => { r.heldThrough = 1; } });
  }

  it("starts a task that was queued at startup exactly once, as a fresh start", async () => {
    const h0 = harness();
    h0.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0].prompt).toContain('type="subsession-start"');
    expect(h.turns[0].prompt).not.toContain('type="subsession-resume"');
    expect(h.store.get("s1")!.transitions.map((x) => x.event)).toEqual(["spawn", "start", "finish"]);
  });

  it("wakes a task whose check-back is missing only after recovery, and never mistakes it for a cut-short turn", async () => {
    const h0 = harness();
    const a = h0.store.create({ parentKey: "dm:owner", title: "active", brief: "b" });
    h0.store.transition(a.id, "start");
    h0.store.update(a.id, (r) => { r.startDelivered = true; });
    const w = h0.store.create({ parentKey: "dm:owner", title: "waits", brief: "b" });
    h0.store.transition(w.id, "start");
    h0.store.update(w.id, (r) => { r.startDelivered = true; });
    h0.store.transition(w.id, "wait_external"); // its cron job is gone
    const h = harness({ maxRunning: 1 }, () => new Promise(() => {}));
    for (const k of [a.sessionKey, w.sessionKey]) { h.registry.add(k); h.sdk.add(k); }
    h.service.start();
    await flush();
    // The resumed task first (it was cut short), the woken one queued behind it.
    expect(h.turns.map((x) => x.key)).toEqual([a.sessionKey]);
    expect(h.store.get(a.id)!.transitions.map((x) => x.event)).toEqual(["spawn", "start", "restart", "start"]);
    expect(h.store.get(w.id)).toMatchObject({ status: "queued", resumeNeeded: false });
    expect(h.store.get(w.id)!.transitions.map((x) => x.event)).toEqual(["spawn", "start", "wait_external", "cron_wake"]);
  });

  it("recovers the same way after two crashes in the middle of recovery as after one clean pass", async () => {
    const seeded = harness();
    seedThree(seeded);
    const seedFile = JSON.stringify(readTableFile(path));

    const fresh = (): Harness => {
      const h = harness({ maxRunning: 0 }); // no slot: no turn runs
      for (const k of ["task:s1", "task:s2", "task:s3"]) { h.registry.add(k); h.sdk.add(k); }
      return h;
    };
    // Reference: one clean recovery.
    const ref = fresh();
    ref.service.start();
    const expected = snapshot(ref.store);
    expect(expected.map((t) => [t.status, t.interruptStreak, t.seenThrough])).toEqual([
      ["queued", 1, 1], ["queued", 1, 1], ["waiting", 0, 0],
    ]);

    // Two starts in a row that each die right after their first recovery write.
    writeTableFile(path, JSON.parse(seedFile));
    for (let run = 0; run < 2; run++) {
      const h = fresh();
      const real = h.store.transition.bind(h.store);
      h.store.transition = ((...args: Parameters<typeof real>) => {
        real(...args);
        throw new Error("crash");
      }) as typeof real;
      h.service.start();
      expect(h.service.available()).toBe(false); // half a recovery is never scheduled on
    }
    const after = fresh();
    after.service.start();
    expect(snapshot(after.store)).toEqual(expected);
    // And once more: recovery is idempotent.
    const again = fresh();
    again.service.start();
    expect(snapshot(again.store)).toEqual(expected);
  });

  it("keeps a completed turn's inputs when its result cannot be written, and says they may have been seen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let failNext = false;
      let n = 0;
      const h = harness({}, working((turn, hh) => {
        n += 1;
        if (n === 1) failNext = true;
        else hh.service.finish(turn.key, "ok");
      }));
      const realUpdate = h.store.update.bind(h.store);
      h.store.update = ((...args: Parameters<typeof realUpdate>) => {
        if (failNext) { failNext = false; throw new Error("disk full"); }
        return realUpdate(...args);
      }) as typeof realUpdate;
      h.service.start();
      const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
      h.service.relay(t.id, "the owner's ask");
      h.service.schedule();
      await flush();
      expect(h.turns).toHaveLength(1);
      expect(h.store.get(t.id)?.pendingInput.map((i) => i.text)).toEqual([expect.stringContaining("the owner's ask")]);
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(h.turns).toHaveLength(2);
      expect(h.turns[1].prompt).toContain('type="subsession-redelivery"');
      expect(h.turns[1].prompt).toContain("the owner's ask");
      expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("consumes only the inputs a turn carried, not ones that arrived during it", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 1) hh.service.relay("s1", "second");
      else hh.service.finish(turn.key, "ok");
    }));
    h.service.start();
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.service.relay(t.id, "first");
    h.service.schedule();
    await flush();
    expect(h.turns[0].prompt).toContain("first");
    expect(h.turns[0].prompt).not.toContain("second");
    expect(h.turns[1].prompt).toContain("second");
    expect(h.turns[1].prompt).not.toContain("first");
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
  });

  it("keeps a stopped task's inputs for the owner, and recovery does not wake it", async () => {
    const h = harness({}, () => ({ ok: false, stopped: true }));
    h.service.start();
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.service.relay(t.id, "kept");
    h.service.schedule();
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", heldThrough: 1, seenThrough: 1 });
    const h2 = harness();
    h2.service.start();
    await flush();
    expect(h2.turns).toHaveLength(0);
    expect(h2.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pendingInput: [{ seq: 1 }] });
  });

  // -------------------------------------------------------------------------
  // Round 5: the invariants, each driven from its real entry point
  // -------------------------------------------------------------------------

  function seed(h: Harness, state: "active" | "finished", patch?: (s: SubsessionStore, id: string) => void): string {
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.transition(t.id, "start");
    h.store.update(t.id, (r) => { r.startDelivered = true; });
    // A completed turn: its conversation is linked in the registry.
    h.sdk.add(t.sessionKey);
    if (state === "finished") h.store.transition(t.id, "finish", { patch: (r) => { r.report = "R"; } });
    patch?.(h.store, t.id);
    return t.id;
  }

  it("admits nothing before recovery and runs no turn before start(), so recovery never touches a live task", async () => {
    const h0 = harness();
    seed(h0, "active"); // s1: its turn was cut short by the restart
    const w = h0.store.create({ parentKey: "dm:owner", title: "w", brief: "b" }); // s2: waits for the owner
    h0.store.transition(w.id, "start");
    h0.store.update(w.id, (r) => { r.startDelivered = true; });
    h0.store.transition(w.id, "stuck", { patch: (r) => { r.heldThrough = 0; } });
    const h = harness({ maxRunning: 3 }, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    for (const k of ["task:s1", "task:s2"]) { h.registry.add(k); h.sdk.add(k); }
    // Channels not up yet, recovery not run: every entry point refuses.
    expect(h.service.available()).toBe(false);
    expect(h.service.relay("s2", "too early").ok).toBe(false);
    expect(h.service.spawn("dm:owner", { title: "x", brief: "y" }).ok).toBe(false);
    expect(h.service.onCronFire("task:s2", "check")).toBe(false);
    expect(h.store.get("s2")?.pendingInput).toEqual([]);
    h.service.recoverAtStartup();
    expect(h.store.get("s1")).toMatchObject({ status: "queued", resumeNeeded: true });
    // Channels ingest from here: input is taken, nothing runs until start().
    expect(h.service.relay("s2", "while starting", said("yes")).ok).toBe(true);
    expect(h.service.spawn("dm:owner", { title: "x", brief: "y" }).ok).toBe(true);
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get("s2")).toMatchObject({ status: "active", resumeNeeded: false });
    // Recovery is done with: calling it again does not mistake s2 for a turn cut short.
    h.service.recoverAtStartup();
    expect(h.store.get("s2")).toMatchObject({ status: "active", resumeNeeded: false, interruptStreak: 0 });
    h.service.start();
    await flush();
    expect(new Set(h.turns.map((t) => t.key))).toEqual(new Set(["task:s1", "task:s2", "task:s3"]));
    const s2 = h.turns.find((t) => t.key === "task:s2")!.prompt;
    expect(s2).toContain("while starting");
    expect(s2).not.toContain('type="subsession-resume"');
    expect(h.turns.find((t) => t.key === "task:s1")!.prompt).toContain('type="subsession-resume"');
  });

  it("holds recovery's notices and report wakes until start()", () => {
    const h0 = harness();
    seed(h0, "finished"); // its report was never delivered
    const h = harness();
    h.registry.add("task:s1"); h.sdk.add("task:s1");
    h.service.recoverAtStartup();
    expect(h.notes.get("dm:owner")?.some((n) => n.includes('type="subsession-report"'))).toBe(true);
    expect(h.wakes).toEqual([]);
    h.service.start();
    expect(h.wakes).toEqual(["dm:owner"]);
  });

  it("does no destructive cleanup of a task restored from a backup, on this start or the next", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const h0 = harness();
    const id = seed(h0, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; r.endedAt = Date.now() - FINISHED_KEEP_MS - DAY; }));
    loseTableToBackup(path, "{broken"); // the backup says finished 8 days ago // the lost primary had reopened it
    const startAgain = (): Harness => {
      const h = harness();
      h.registry.add("task:s1"); h.sdk.add("task:s1");
      h.cron.set("task:s1", 1);
      h.service.start();
      return h;
    };
    const h1 = startAgain();
    expect(h1.store.get(id)).toMatchObject({ status: "finished", restored: true });
    expect(h1.unlinked).toEqual([]);
    expect(h1.cron.get("task:s1")).toBe(1);
    // Its check-back fires: ignored, and the job is not removed either.
    expect(h1.service.onCronFire("task:s1", "check")).toBe(false);
    expect(h1.cron.get("task:s1")).toBe(1);
    // The next start finds nothing unknown in the registry, but the table is
    // not trusted again while a record is still restored.
    const h2 = startAgain();
    expect(h2.store.read().untrusted).toBeDefined();
    expect(h2.store.get(id)).toMatchObject({ status: "finished", restored: true });
    expect(h2.unlinked).toEqual([]);
    expect(h2.cron.get("task:s1")).toBe(1);
  });

  it("does not mark a restored ended task, and once the owner trusts the table it is forgotten as usual", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const h0 = harness();
    const id = seed(h0, "active");
    h0.store.transition(id, "fail", { reason: "x", patch: (r) => { r.endedAt = Date.now() - ENDED_KEEP_MS - DAY; } });
    loseTableToBackup(path, "{broken");
    const startAgain = (): Harness => {
      const h = harness();
      h.registry.add("task:s1"); h.sdk.add("task:s1");
      h.service.start();
      return h;
    };
    const h1 = startAgain();
    // Read from the backup: a failed record is not marked restored (failed
    // never changes again), but the table stays untrusted until the owner
    // has looked: nothing is forgotten or unlinked meanwhile.
    expect(h1.store.get(id)?.restored).toBeUndefined();
    expect(h1.unlinked).toEqual([]);
    expect(h1.store.read().untrusted).toBeDefined();
    const h2 = startAgain();
    expect(h2.store.get(id)).toBeDefined();
    expect(h2.unlinked).toEqual([]);
    expect(h2.service.trust()).toEqual({ ok: true, unlinked: 0, failed: 0 });
    const h3 = startAgain();
    expect(h3.store.get(id)).toBeUndefined();
    expect(h3.unlinked).toEqual(["task:s1"]);
  });

  it("drops a restored mark an older table left on an ended task, and keeps the table's mark", () => {
    const h0 = harness();
    const id = seed(h0, "active");
    h0.store.transition(id, "cancel");
    const table = readTableFile(path);
    table.tasks[0].restored = true;
    table.untrusted = { since: Date.now(), reason: "recovered" };
    writeTableFile(path, table);
    const h1 = harness();
    h1.registry.add("task:s1"); h1.sdk.add("task:s1");
    h1.service.start();
    expect(h1.store.get(id)?.restored).toBeUndefined();
    expect(h1.store.read().untrusted).toBeDefined();
  });

  it("never trusts a recovered table on its own, however old the recovery: the owner's /s trust does", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const h0 = harness();
    const id = seed(h0, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; r.endedAt = Date.now() - FINISHED_KEEP_MS - DAY; }));
    loseTableToBackup(path, "{broken"); // task:s2 is a task the lost table had (open, or waiting on the owner):
    // the backup does not know it.
    const startAgain = async (): Promise<Harness> => {
      const h = harness();
      for (const key of ["task:s1", "task:s2"]) { h.registry.add(key); h.sdk.add(key); }
      h.service.start();
      await flush();
      return h;
    };
    const h1 = await startAgain();
    expect(h1.store.get(id)).toMatchObject({ status: "finished", restored: true });
    expect(h1.unlinked).toEqual([]);
    // Told once, with what is kept and how to end it.
    const notice = h1.notices.filter((n) => n.to === "owner");
    expect(notice).toHaveLength(1);
    expect(notice[0].text).toContain("sub-sessions from the backup: 1");
    expect(notice[0].text).toContain("the backup doesn't know: 1");
    expect(notice[0].text).toContain("/s trust");
    // A year on, nothing has moved by itself.
    const old = readTableFile(path);
    old.untrusted.since = Date.now() - 365 * DAY;
    writeTableFile(path, old);
    const h2 = await startAgain();
    expect(h2.store.read().untrusted).toBeDefined();
    expect(h2.store.get(id)).toMatchObject({ status: "finished", restored: true });
    expect(h2.unlinked).toEqual([]);
    expect(h2.notices).toHaveLength(0);
    // The owner checked it.
    expect(h2.service.trust()).toEqual({ ok: true, unlinked: 1, failed: 0 });
    expect(h2.unlinked).toEqual(["task:s2"]);
    expect(h2.store.get(id)?.restored).toBeUndefined();
    const h3 = await startAgain();
    expect(h3.store.get(id)).toMatchObject({ status: "archived" });
    expect(h3.unlinked).toContain("task:s1");
    // task:s2's id is never given out again.
    const spawned = h3.service.spawn("dm:owner", { title: "new", brief: "b" });
    expect(spawned.ok && spawned.record.id).toBe("s3");
  });

  it("tells the owner once per mark, even when the start that set it never got to; with no registry, says the count is unknown", async () => {
    const h0 = harness();
    seed(h0, "active");
    loseTableToBackup(path, "{broken");
    const h1 = harness();
    h1.registryReadable = false;
    h1.service.start();
    await flush();
    const told = h1.notices.filter((n) => n.text.includes("/s trust"));
    expect(told).toHaveLength(1);
    expect(told[0].text).toContain("can't tell how many");
    expect(h1.store.read().untrusted).toMatchObject({ reason: "recovered", notified: true });
    // A mark the owner was never told about (that start was cut short).
    const table = readTableFile(path);
    delete table.untrusted.notified;
    writeTableFile(path, table);
    const h2 = harness();
    h2.registry.add("task:s1"); h2.sdk.add("task:s1"); h2.registry.add("task:s2");
    h2.service.start();
    await flush();
    const again = h2.notices.filter((n) => n.text.includes("/s trust"));
    expect(again).toHaveLength(1);
    expect(again[0].text).toContain("the backup doesn't know: 1");
    const h3 = harness();
    h3.registry.add("task:s1"); h3.sdk.add("task:s1"); h3.registry.add("task:s2");
    h3.service.start();
    await flush();
    expect(h3.notices.filter((n) => n.text.includes("/s trust"))).toHaveLength(0);
    expect(h3.unlinked).toEqual([]);
  });

  it("marks a missing table lost when the session registry cannot say what it holds", async () => {
    const h1 = harness();
    h1.registryReadable = false;
    h1.service.start();
    await flush();
    expect(h1.store.read().untrusted).toMatchObject({ reason: "lost", notified: true });
    expect(h1.notices.filter((n) => n.text.includes("/s trust"))).toHaveLength(1);
    // A task spawned meanwhile does not make the next start's table a clean one.
    h1.registryReadable = true;
    h1.service.spawn("dm:owner", { title: "x", brief: "y" });
    h1.service.stop();
    const h2 = harness();
    h2.registry.add("task:s1"); h2.registry.add("task:s7"); h2.sdk.add("task:s7");
    h2.service.start();
    expect(h2.unlinked).toEqual([]);
  });

  it("says how many unknown conversations /s trust could not let go", () => {
    const h0 = harness();
    seed(h0, "active");
    h0.store.markUntrusted("lost");
    const h = harness();
    h.registry.add("task:s1"); h.sdk.add("task:s1"); h.registry.add("task:s2");
    h.service.start();
    (h.service as unknown as { deps: { unlinkRegistryEntry: () => void } }).deps.unlinkRegistryEntry = () => { throw new Error("disk full"); };
    expect(h.service.trust()).toEqual({ ok: true, unlinked: 0, failed: 1 });
  });

  it("refuses /s trust while the session registry cannot be read: which entries are unknown would be a guess", () => {
    const h0 = harness();
    seed(h0, "active");
    h0.store.markUntrusted("lost");
    const h1 = harness();
    h1.registryReadable = false;
    h1.service.start();
    expect(h1.service.trust()).toEqual({ ok: false, reason: "registry" });
    expect(h1.store.read().untrusted).toBeDefined();
    expect(h1.unlinked).toEqual([]);
  });

  it("still owes a continue turn after that turn's result could not be written", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let failNext = false;
      let n = 0;
      const h = harness({}, working((turn, hh) => {
        n += 1;
        if (n === 2) failNext = true;
        if (n === 3) hh.service.finish(turn.key, "ok");
      }));
      const realUpdate = h.store.update.bind(h.store);
      h.store.update = ((...args: Parameters<typeof realUpdate>) => {
        if (failNext) { failNext = false; throw new Error("disk full"); }
        return realUpdate(...args);
      }) as typeof realUpdate;
      h.service.start();
      const t = spawn(h);
      await flush();
      // Turn 2 was a continue with no input, and its result was not written.
      expect(h.turns).toHaveLength(2);
      expect(h.turns[1].prompt).toContain('type="subsession-continue"');
      expect(h.store.get(t.id)?.status).toBe("active");
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(h.turns).toHaveLength(3);
      expect(h.turns[2].prompt).toContain('type="subsession-continue"');
      expect(h.store.get(t.id)?.status).toBe("finished");
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // -------------------------------------------------------------------------
  // Fresh review of round 5
  // -------------------------------------------------------------------------

  it("counts an answer as delivered when the same message is sent again and goes out, and a turn with no input never keeps anything", async () => {
    let n = 0;
    const h = harness({}, async (turn, hh) => {
      n += 1;
      if (n === 1) {
        // No input carried: a note that could not be saved here is no lost answer.
        hh.noteWriteFails = 1;
        await hh.service.notify(turn.key, "progress");
        hh.service.noteToolUse(turn.key);
        hh.store.transition("s1", "stuck");
        return { ok: true };
      }
      hh.noteWriteFails = 1;
      await hh.service.notify(turn.key, "status: halfway");
      await hh.service.notify(turn.key, "status: halfway");
      hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", failStreak: 0 });
    h.service.relay(t.id, "status?", said("yes"));
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
    // Handed over once (the retry), and the failed first attempt left nothing behind.
    expect(messageNotes(h).filter((n) => n.includes("status: halfway"))).toHaveLength(1);
    expect(messageNotes(h).filter((n) => n.includes("progress"))).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("keeps the input when a send failed and a later send of OTHER words went out: that one answered something else", async () => {
    let n = 0;
    const h = harness({}, async (turn, hh) => {
      n += 1;
      if (n === 1) { hh.service.noteToolUse(turn.key); hh.store.transition("s1", "stuck"); return { ok: true }; }
      if (n === 2) {
        hh.noteWriteFails = 1;
        expect((await hh.service.notify(turn.key, "the answer to your question")).ok).toBe(false);
        expect((await hh.service.notify(turn.key, "unrelated: tests are running")).ok).toBe(true);
        hh.service.noteToolUse(turn.key);
        return { ok: true };
      }
      await hh.service.notify(turn.key, "the answer to your question");
      hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "what is the answer?", said("yes"));
    await flush();
    // The turn that lost its answer kept the input; the next one got it
    // again, shown the message that never went out.
    expect(h.turns).toHaveLength(3);
    expect(h.turns[2].prompt).toContain("what is the answer?");
    expect(h.turns[2].prompt).toContain('name="answer"');
    expect(h.turns[2].prompt).toContain("the answer to your question");
    expect(h.turns[2].prompt).not.toContain("unrelated: tests are running");
    // Handed over once, by the turn that got the question again (the failed note was taken back).
    expect(messageNotes(h).filter((x) => x.includes("the answer to your question"))).toHaveLength(1);
    expect(h.sent).toEqual([]);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
  });

  it("holds a finished task's failing answer only through what that turn carried: input that arrived during it gets a turn", async () => {
    const h = harness();
    seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    let n = 0;
    h.onTurn = (turn, hh) => {
      n += 1;
      if (n === 2) hh.service.relay("s1", "newer question");
      if (n <= 2) return { ok: false };
      void hh.service.notify(turn.key, "both answered");
      return { ok: true };
    };
    h.service.start();
    h.service.relay("s1", "first question");
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.turns[2].prompt).toContain("first question");
    expect(h.turns[2].prompt).toContain("newer question");
    expect(h.store.get("s1")).toMatchObject({ status: "finished", heldThrough: 1, pendingInput: [] });
  });

  it("still continues an active task when what follows its turn's result cannot be written", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 1) hh.cron.set(turn.key, 1);
      else { hh.cron.delete(turn.key); hh.service.finish(turn.key, "ok"); }
    }));
    const realTransition = h.store.transition.bind(h.store);
    let failWait = true;
    h.store.transition = ((...args: Parameters<typeof realTransition>) => {
      if (args[1] === "wait_external" && failWait) { failWait = false; throw new Error("disk full"); }
      return realTransition(...args);
    }) as typeof realTransition;
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1].prompt).toContain('type="subsession-continue"');
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("does not take an unreadable registry for an empty one at start: nothing is failed, unlinked, trusted again, or run without its history", async () => {
    const h0 = harness();
    const id = seed(h0, "active");
    h0.store.markUntrusted("lost");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      h.sdk.delete("task:s1"); // a fresh process: the unreadable registry's last-good state is empty
      h.registryReadable = false; // and so it answers: no task sessions at all
      h.service.start();
      await flush();
      expect(h.store.get(id)?.status).not.toBe("failed");
      expect(h.unlinked).toEqual([]);
      expect(h.store.read().untrusted).toBeDefined();
      // Not dispatched: a turn now would start a new conversation without its history.
      expect(h.turns).toHaveLength(0);
      expect(h.store.get(id)?.status).toBe("queued");
      expect(h.notices.filter((n) => n.to === "owner" && n.text.includes("on hold"))).toHaveLength(1);
      // An owner start is held the same way.
      expect(h.service.startTask(id, "the owner started it")).toBe(false);
      vi.advanceTimersByTime(REGISTRY_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(0);
      // Readable again, with its conversation: it resumes.
      h.registryReadable = true;
      h.sdk.add("task:s1");
      vi.advanceTimersByTime(REGISTRY_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(1);
      expect(h.turns[0].prompt).toContain('type="subsession-resume"');
      expect(h.store.get(id)?.status).toBe("finished");
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a finished task's turn while the registry is unreadable without spinning, and answers once it can be read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({}, (turn, hh) => { void hh.service.notify(turn.key, "answer"); return { ok: true }; });
      const id = seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
      h.service.start();
      let asked = 0;
      h.registryReadable = false;
      const readable = (h.service as unknown as { deps: { registryReadable: () => boolean } }).deps;
      const real = readable.registryReadable;
      readable.registryReadable = () => {
        asked += 1;
        if (asked > 50) throw new Error("the driver is spinning on a held turn");
        return real();
      };
      expect(h.service.relay(id, "one more thing").ok).toBe(true);
      await flush();
      expect(asked).toBeLessThan(5);
      expect(h.turns).toHaveLength(0);
      expect(h.service.isHeld(id)).toBe(true);
      expect(h.store.get(id)).toMatchObject({ status: "finished", pendingInput: [{ seq: 1 }] });
      // Still unreadable at the recheck: held again, once.
      vi.advanceTimersByTime(REGISTRY_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(0);
      h.registryReadable = true;
      vi.advanceTimersByTime(REGISTRY_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(1);
      expect(h.store.get(id)).toMatchObject({ status: "finished", pendingInput: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an owner's start the registry held still passes the quota gate once it can be read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({ maxRunning: 0 }, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
      h.service.start();
      h.quota = 95;
      h.registryReadable = false;
      expect(h.service.startTask(t.id, "the owner started it")).toBe(false);
      expect(h.service.isHeld(t.id)).toBe(true);
      h.registryReadable = true;
      vi.advanceTimersByTime(REGISTRY_RECHECK_MS);
      await flush();
      // Not paused at the gate: the owner asked for this start.
      expect(h.turns).toHaveLength(1);
      expect(h.store.get(t.id)?.status).toBe("finished");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an owner's start keeps its gate pass through a /compact that runs first", async () => {
    const h = harness({ maxRunning: 0 }, working((turn, hh) => { if (!turn.bare) hh.service.finish(turn.key, "ok"); }));
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.update(t.id, (r) => { r.compactPending = true; });
    h.service.start();
    h.quota = 95;
    expect(h.service.startTask(t.id, "the owner started it")).toBe(true);
    await flush();
    // The compact, then its first real turn: not paused at the gate in between.
    expect(h.turns.some((x) => x.prompt.startsWith("/compact"))).toBe(true);
    expect(h.turns.some((x) => x.prompt.includes("subsession-start"))).toBe(true);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("makes an owner's start that the registry held past the slot cap once it can be read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness({ maxRunning: 0 }, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
      h.service.start();
      h.registryReadable = false;
      expect(h.service.startTask(t.id, "the owner started it")).toBe(false);
      expect(h.service.isHeld(t.id)).toBe(true);
      h.registryReadable = true;
      vi.advanceTimersByTime(REGISTRY_RECHECK_MS);
      await flush();
      expect(h.turns).toHaveLength(1);
      expect(h.store.get(t.id)?.status).toBe("finished");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a task with history whose conversation the readable registry no longer has, rather than start it over", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    const id = seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    h.service.start();
    h.sdk.delete("task:s1"); // lost after start (another process cleared it)
    h.service.relay(id, "one more thing");
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(id)?.status).toBe("failed");
    expect(noticeNotes(h).some((n) => n.includes("could not be found") && n.includes("(kind: conversation_lost)"))).toBe(true);
    expect(h.notices).toEqual([]);
  });

  it("reads the task table the same number of times at start however many ended tasks it holds", () => {
    const readsWith = (count: number) => {
      const own = mkdtempSync(join(dir, "reads-"));
      const h = subsessionHarness({ path: join(own, "subsessions.json"), cfg: { ownerMessages: "direct" }, onTurn: () => ({ ok: true }) });
      for (let i = 0; i < count; i++) seed(h, "finished", (st, id) => st.update(id, (r) => { r.reportDelivered = true; }));
      const read = vi.spyOn(h.store, "read");
      h.service.recoverAtStartup(); // the reconcile and the sweep run here
      const reads = read.mock.calls.length;
      read.mockRestore();
      return reads;
    };
    expect(readsWith(12)).toBe(readsWith(2));
  });

  it("never archives a finished task that still owes an answer, pending or held, however old", () => {
    const old = Date.now() - FINISHED_KEEP_MS - 24 * 60 * 60 * 1000;
    const h = harness();
    const held = seed(h, "finished", (s, i) => s.update(i, (r) => {
      r.reportDelivered = true;
      r.endedAt = old;
      appendInput(r, "unanswered question", HARNESS);
      r.heldThrough = 1;
    }));
    const pending = seed(h, "finished", (s, i) => s.update(i, (r) => {
      r.reportDelivered = true;
      r.endedAt = old;
      appendInput(r, "still owed", HARNESS);
    }));
    const idle = seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; r.endedAt = old; }));
    h.service.recoverAtStartup(); // the sweep runs here
    expect(h.store.get(held)).toMatchObject({ status: "finished", pendingInput: [{ seq: 1, text: "unanswered question" }] });
    expect(h.store.get(pending)).toMatchObject({ status: "finished", pendingInput: [{ seq: 1, text: "still owed" }] });
    expect(h.store.get(idle)?.status).toBe("archived");
    expect(h.unlinked).toEqual(["task:s3"]);
  });

  it("makes a start asked for before dispatch opened as soon as start() opens it, past the slot cap", async () => {
    const h = harness({ maxRunning: 0 }, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.service.recoverAtStartup();
    expect(h.service.startTask(t.id, "the owner started it")).toBe(true);
    expect(h.store.get(t.id)?.status).toBe("queued");
    await flush();
    expect(h.turns).toHaveLength(0);
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });
});

describe("SubsessionService: no new task id while the registry can't be read", () => {
  it("refuses task_spawn with a lost table and an unreadable registry, and never reuses task:s1 once it can be read", async () => {
    const h = harness();
    // The table and its backup are gone; the registry still links an old task's conversation.
    h.registry.add("task:s1");
    h.sdk.add("task:s1");
    h.registryReadable = false;
    h.service.start();
    await flush();
    const refused = h.service.spawn("dm:owner", { title: "New job", brief: "Do the new thing." });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toMatch(/registry can't be read/);
    expect(h.store.list()).toHaveLength(0);
    expect(h.store.read().nextId).toBe(1);
    expect(h.turns).toHaveLength(0);

    // Readable again: the new task gets an id past every linked task session.
    h.registryReadable = true;
    const record = spawn(h, "New job");
    expect(record.id).toBe("s2");
    expect(record.sessionKey).toBe("task:s2");
    await flush();
    expect(h.turns.map((t) => t.key)).not.toContain("task:s1");
  });
});

describe("SubsessionService: report notes are matched by report, and an unread one keeps its task", () => {
  it("never archives (or forgets) a finished task while its report note is unread", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "the whole report")));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportDelivered: true });
    h.store.update(t.id, (r) => { r.endedAt = Date.now() - FINISHED_KEEP_MS - 24 * 60 * 60 * 1000; });

    // A restart with the note still unread: the task stays finished.
    const h2 = harness();
    h2.notes = h.notes;
    h2.service.recoverAtStartup(); // the sweep runs here
    expect(h2.store.get(t.id)?.status).toBe("finished");
    expect(h2.unlinked).toEqual([]);

    // Read: the next start archives it.
    const h3 = harness();
    h3.service.recoverAtStartup();
    expect(h3.store.get(t.id)?.status).toBe("archived");
  });

  it("delivers a second report while the first one's note is still unread", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 2) hh.service.reopen(turn.key);
      hh.service.finish(turn.key, `report ${n}`);
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportSeq: 1, reportDelivered: true });
    // Woken again before the owning session read the first report.
    expect(h.service.relay(t.id, "one more thing").ok).toBe(true);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", report: "report 2", reportSeq: 2, reportDelivered: true });
    const reports = (h.notes.get("dm:owner") ?? []).filter((note) => note.includes('type="subsession-report"'));
    expect(reports).toHaveLength(2);
    expect(reports[0]).toContain('name="s1#1"');
    expect(reports[0]).toContain("report 1");
    expect(reports[1]).toContain('name="s1#2"');
    expect(reports[1]).toContain("report 2");
    expect(h.wakes).toEqual(["dm:owner", "dm:owner"]);
  });
});

describe("SubsessionService: a record from before report seqs", () => {
  it("numbers the next report past an older one that has no seq", async () => {
    const h = harness({}, working((turn, hh) => { hh.service.reopen(turn.key); hh.service.finish(turn.key, "second"); }));
    h.service.start();
    const t = spawn(h);
    h.store.update(t.id, (r) => { r.report = "first"; delete r.reportSeq; });
    h.service.finish(t.sessionKey, "second");
    expect(h.store.get(t.id)?.reportSeq).toBe(2);
  });
});

describe("SubsessionService: the wall-clock cap", () => {
  const HOUR = 3_600_000;
  it("pauses a task for the owner once it has been active on its own past maxActiveHours; the owner's word buys another stretch", async () => {
    let n = 0;
    const h = harness({ maxActiveHours: 24 }, working((turn, hh) => {
      n += 1;
      // Its first turn takes it past the cap.
      if (n === 1) hh.store.update("s1", (r) => { r.activeMs = 25 * HOUR; });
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

    // The owner says go on (their message attached): that turn runs, and so does the continue after it.
    expect(h.service.relay(t.id, "keep going", said("keep going")).ok).toBe(true);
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
  it("the main session's own note lifts a quota pause (no owner message attached), and the task keeps going with the window still high", async () => {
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
    expect(h.turns[0].prompt).toContain("not the owner's yes");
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
    (h.service as unknown as { deps: { now: () => number } }).deps.now = () => clock;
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
    (h.service as unknown as { deps: { now: () => number } }).deps.now = () => clock;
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
  it("a question to the owner is never answered by the main session's own note, quota pause or not (only pauses are lifted)", async () => {
    const h = harness({}, working((turn, hh) => { void hh.service.ask(turn.key, "Merge now?"); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.store.get(t.id)?.askViaMain?.text).toBe("Merge now?");
    expect(h.store.get(t.id)?.pausedBy).toBeUndefined();
    const turns = h.turns.length;
    h.quota = 90;
    const out = h.service.relay(t.id, "Yes, merge it");
    expect(out).toMatchObject({ ok: true, changed: false, held: "answer" });
    expect(out.released).toBeUndefined();
    await flush();
    expect(h.turns).toHaveLength(turns);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", askViaMain: { text: "Merge now?" } });
    // A pause mark left on a record that waits on a question lifts nothing either.
    h.store.update(t.id, (r) => { r.pausedBy = { kind: "quota" }; });
    expect(h.service.relay(t.id, "go on")).toMatchObject({ ok: true, held: "answer" });
    await flush();
    expect(h.turns).toHaveLength(turns);
    // The owner's own words end the wait.
    h.onTurn = working((turn, hh) => hh.service.finish(turn.key, "done"));
    expect(h.service.relay(t.id, "They said yes", said("yes")).ok).toBe(true);
    await flush();
    expect(h.turns.length).toBeGreaterThan(turns);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("a stop the owner made, a self-restart and a wait that recorded nothing are not lifted by the main session's note", async () => {
    for (const mark of [{ kind: "stopped_by_owner" as const }, undefined]) {
      const h = harness({}, working());
      h.quota = 90;
      h.service.start();
      const t = spawn(h);
      await flush();
      h.store.update(t.id, (r) => { if (mark) r.pausedBy = mark; else delete r.pausedBy; });
      expect(h.service.relay(t.id, "go on")).toMatchObject({ ok: true, changed: false, held: "paused" });
      await flush();
      expect(h.turns).toHaveLength(0);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
      h.service.stop();
    }
  });

  it("decides on the reading taken just before the turn (freshenQuota is awaited first)", async () => {
    const h = harness({}, working());
    // The file is stale (nothing known); the fresh read finds the week at 90%.
    (h.service as unknown as { deps: { freshenQuota: () => Promise<void> } }).deps.freshenQuota = async () => {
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
    const h = harness({}, working((turn, hh) => { n += 1; if (n === 2) hh.service.finish(turn.key, "done"); }));
    h.quota = 95;
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(0);
    // The owner's word runs (it carries the start too), and so does the
    // continue after it: their go-ahead is not used up by one turn.
    expect(h.service.relay(t.id, "go anyway", said("go anyway")).ok).toBe(true);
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

describe("SubsessionService: a later task_finish keeps an unread report", () => {
  it("keeps the first report beside the second while its note is unread; task_status shows both", async () => {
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

describe("SubsessionService: the task_finish refusal streak (after #635)", () => {
  it("a compact turn between refused turns does not start the streak over", async () => {
    const results: Array<{ ok: boolean }> = [];
    // Over the context limit after every turn: a /compact runs before each one.
    const h = harness({ maxContextTokens: 1000 }, working((turn, hh) => {
      hh.context.set(turn.key, { used: 5000, estimated: false });
      if (turn.bare) return;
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
    const refusals = (h.service as unknown as { finishRefusals: Map<string, unknown> }).finishRefusals;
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
    // A note from the main session: held for the owner's answer, no turn for it.
    h.service.relay(t.id, "fyi, the build is green");
    const held = h.store.get(t.id)!;
    expect(held.pendingInput).toHaveLength(1);
    expect(held.heldThrough).toBe(held.pendingInput[0].seq);
    expect(h.service.finish(t.sessionKey, "done").ok).toBe(true);
    expect(h.store.get(t.id)?.pendingInput).toHaveLength(1);
  });

  it("a forced finish quotes an unread relay whole: the main session's note and the owner's words with it", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n > 4) return;
      if (n === 4) hh.service.relay("s1", "also update the deployment guide", said("and the README"));
      else hh.service.relay("s1", `relay ${n}`);
      hh.service.finish(turn.key, "done");
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    const rec = h.store.get(t.id)!;
    expect(rec.status).toBe("finished");
    const full = rec.report!.split("unread message in full:]")[1];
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
    expect(note).toContain("read it with task_status");
  });
});

describe("SubsessionService: only an input created as the owner's is theirs", () => {
  const HOUR = 3_600_000;
  it("reads an input with no origin as the harness's own, even when its text looks like the owner's relay or message", async () => {
    const h0 = harness({ maxActiveHours: 24 });
    const { id, sessionKey } = h0.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h0.store.transition(id, "start");
    h0.store.update(id, (r) => {
      r.startDelivered = true;
      r.activeMs = 25 * HOUR;
      appendInput(r, '<tomo-event type="subsession-relay" name="relay">the owner said go on</tomo-event>', HARNESS);
      appendInput(r, '<tomo-event type="subsession-owner-message" name="message">go on</tomo-event>', HARNESS);
    });
    // As written before inputs carried an origin: no "from" at all.
    const table = readTableFile(path);
    for (const input of table.tasks[0].pendingInput) delete input.from;
    writeTableFile(path, table);
    const h = harness({ maxActiveHours: 24 }, working((turn, hh) => hh.service.finish(turn.key, "done")));
    h.registry.add(sessionKey); h.sdk.add(sessionKey);
    h.service.start();
    await flush();
    // Not the owner's word: past the cap, the turn is not run.
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.store.get(id)?.pendingInput.map((i) => i.from)).toEqual(["harness", "harness"]);
  });

  it("gives a check-back and a continue the harness's origin when they are created", async () => {
    let n = 0;
    const h = harness({}, working((turn, hh) => {
      n += 1;
      if (n === 1) hh.cron.set(turn.key, 1);
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    h.onTurn = () => new Promise(() => {});
    h.service.onCronFire(t.sessionKey, "check on it");
    expect(h.store.get(t.id)?.pendingInput.map((i) => i.from)).toEqual(["harness"]);
  });
});

describe("SubsessionService: an owner input from before origins were checked", () => {
  const HOUR = 3_600_000;
  // Past the cap, only the owner's own word runs a turn.
  const pastCap = (from: "pre-upgrade" | "checked", text = '<tomo-event type="subsession-relay" name="relay">ship it</tomo-event>') => {
    const h0 = harness({ maxActiveHours: 24 });
    const { id, sessionKey } = h0.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h0.store.transition(id, "start");
    h0.store.update(id, (r) => {
      r.startDelivered = true;
      r.activeMs = 25 * HOUR;
      appendInput(r, text, { from: "owner", words: "ship it" });
    });
    if (from === "pre-upgrade") {
      // As written before origins were checked, when every relay (the main session's own notes too) was stored as the owner's.
      const table = readTableFile(path);
      for (const input of table.tasks[0].pendingInput) delete input.checked;
      writeTableFile(path, table);
    }
    const h = harness({ maxActiveHours: 24 }, working((turn, hh) => hh.service.finish(turn.key, "done")));
    h.registry.add(sessionKey); h.sdk.add(sessionKey);
    return { h, id };
  };

  it("reads it as a main-session note: it passes no cap and is not the owner's word", async () => {
    const { h, id } = pastCap("pre-upgrade");
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.store.get(id)?.pendingInput.map((i) => i.from)).toEqual(["main"]);
  });

  it("keeps an owner's /s or panel message from then the owner's: only the harness writes that envelope", async () => {
    const { h, id } = pastCap("pre-upgrade", formatOwnerMessageEvent("ship it"));
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(id)?.status).toBe("finished");
  });

  it("keeps an owner input written now the owner's across a restart", async () => {
    const { h, id } = pastCap("checked");
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(id)?.status).toBe("finished");
  });
});

describe("SubsessionService: room kept for the owner's wake", () => {
  const waitingOnOwner = async () => {
    const h = harness({ maxActiveHours: 24 }, working((turn, hh) => hh.service.finish(turn.key, "done")));
    const { id, sessionKey } = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.transition(id, "start");
    h.store.update(id, (r) => { r.startDelivered = true; r.activeMs = 25 * 3_600_000; appendInput(r, "m", HARNESS); });
    h.registry.add(sessionKey); h.sdk.add(sessionKey);
    h.cron.set(sessionKey, 1);
    h.service.start();
    await flush();
    expect(h.store.get(id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.turns).toHaveLength(0);
    // A wait only the owner ends (a note of the main session's would lift the cap pause itself).
    h.store.update(id, (r) => { r.pausedBy = { kind: "stopped_by_owner" }; });
    return { h, id, sessionKey };
  };

  it("stops holding main-session notes and check-backs short of the limit, so the owner's message still wakes it", async () => {
    const { h, id, sessionKey } = await waitingOnOwner();
    for (let i = 0; h.store.get(id)!.pendingInput.length < PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE; i++) {
      expect(h.service.relay(id, `note ${i}`)).toMatchObject({ ok: true, held: "paused" });
    }
    expect(h.service.relay(id, "one more note")).toMatchObject({ ok: false });
    expect(h.service.onCronFire(sessionKey, "check on it")).toBe(false);
    expect(h.store.get(id)!.pendingInput).toHaveLength(PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE);
    // The owner's own word still fits, and wakes it.
    expect(h.service.relay(id, "go ahead", said("go ahead")).ok).toBe(true);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(id)?.status).toBe("finished");
  });

  it("takes the owner's word even with the queue already full when it started waiting", async () => {
    for (const via of ["relay", "message"] as const) {
      const { h, id } = await waitingOnOwner();
      h.store.update(id, (r) => { while (r.pendingInput.length < PENDING_INPUT_MAX) appendInput(r, `earlier ${r.pendingInput.length}`, HARNESS); });
      expect(h.service.relay(id, "a note")).toMatchObject({ ok: false });
      const woke = via === "relay" ? h.service.relay(id, "go ahead", said("go ahead")) : h.service.ownerMessage("dm:owner", id, "go ahead", { messageId: "m1" });
      expect(woke).toMatchObject({ ok: true });
      expect(h.store.get(id)!.pendingInput).toHaveLength(PENDING_INPUT_MAX + 1);
      await flush();
      expect(h.turns).toHaveLength(1);
      h.service.stop();
    }
  });

  it("takes the owner's /s message too", async () => {
    const { h, id } = await waitingOnOwner();
    while (h.store.get(id)!.pendingInput.length < PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE) expect(h.service.relay(id, `n${h.store.get(id)!.pendingInput.length}`).ok).toBe(true);
    expect(h.service.ownerMessage("dm:owner", id, "go", { messageId: "m1" })).toMatchObject({ ok: true });
    await flush();
    expect(h.turns).toHaveLength(1);
  });
});

describe("SubsessionService: the recovery notice is marked told only once it went out", () => {
  const recovered = () => {
    const h0 = harness();
    const { id } = h0.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h0.store.transition(id, "start");
    h0.store.transition(id, "finish");
    h0.store.update(id, (r) => { r.reportDelivered = true; });
    loseTableToBackup(path, "{broken");
  };
  const told = (h: Harness) => h.notices.filter((n) => n.to === "owner" && n.text.includes("/s trust")).length;

  for (const failure of ["throw", "unreachable"] as const) {
    it(`tells the owner again next start when the notice could not be sent (${failure})`, async () => {
      recovered();
      const h1 = harness();
      h1.ownerNotice = failure;
      h1.service.start();
      await flush();
      expect(h1.store.read().untrusted).toMatchObject({ reason: "recovered" });
      expect(h1.store.read().untrusted?.notified).toBeUndefined();
      const h2 = harness();
      h2.service.start();
      await flush();
      expect(told(h2)).toBe(1);
      expect(h2.store.read().untrusted?.notified).toBe(true);
      const h3 = harness();
      h3.service.start();
      await flush();
      expect(told(h3)).toBe(0);
    });
  }

  it("does not mark it told when dispatch never opened (a start cut short)", async () => {
    recovered();
    const h1 = harness();
    h1.service.recoverAtStartup();
    await flush();
    expect(h1.store.read().untrusted?.notified).toBeUndefined();
    const h2 = harness();
    h2.service.start();
    await flush();
    expect(told(h2)).toBe(1);
  });
});

describe("SubsessionService: a failed task hands back what it never answered", () => {
  it("quotes the owner's unanswered messages in the failure notice", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    await flush();
    // Waiting for the owner now (no progress).
    expect(h.store.get(t.id)?.status).toBe("waiting");
    // The owner answers; before its turn runs, the conversation is gone.
    h.onTurn = () => new Promise(() => {});
    h.sdk.delete(t.sessionKey);
    const before = noticeNotes(h).length;
    expect(h.service.relay(t.id, "use the staging database, not prod", said("use the staging database, not prod")).ok).toBe(true);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("failed");
    const failed = noticeNotes(h).slice(before);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("use the staging database, not prod");
    expect(failed[0]).toContain("(kind: conversation_lost)");
    // The handback note after it says the same, in full.
    const last = (h.notes.get("dm:owner") ?? []).at(-1)!;
    expect(last).toContain('type="subsession-handback"');
    expect(last).toContain("use the staging database, not prod");
    expect(h.store.get(t.id)?.handedBack).toBe(true);
    expect(h.notices).toEqual([]);
  });

  it("hands every unanswered message back in full, in a pinned note; the record is forgotten only once that note is written", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("waiting");
    h.onTurn = () => new Promise(() => {});
    // Six long messages: the notice shows a few excerpts, the note has them all.
    const long = (n: number) => `message ${n}: ${"x".repeat(500)} END-${n}`;
    h.store.update(t.id, (r) => { for (let n = 1; n <= 5; n++) appendInput(r, `<relay>${long(n)}</relay>`, { from: "owner", words: long(n) }); });
    h.sdk.delete(t.sessionKey);
    // The notice note, the activity note it falls back to (the notice goes to the chat then), and the handback note all fail to write.
    h.noteWriteFails = 3;
    expect(h.service.relay(t.id, long(6), said(long(6))).ok).toBe(true);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "failed" });
    expect(h.store.get(t.id)?.handedBack).toBeUndefined();
    // 30 days on, the sweep tries the handback again before it forgets. The
    // owning session has read the notices about it by then (an unread one
    // would keep the record on its own).
    h.store.update(t.id, (r) => { r.endedAt = Date.now() - ENDED_KEEP_MS - 60_000; });
    h.notes.set("dm:owner", (h.notes.get("dm:owner") ?? []).filter((n) => !isNoticeNote(n)));
    const h2 = harness();
    h2.notes = h.notes;
    h2.noteWriteFails = 1;
    h2.service.recoverAtStartup();
    expect(h2.store.get(t.id)?.status).toBe("failed"); // kept: the handback could not be written
    const h3 = harness();
    h3.service.recoverAtStartup();
    expect(h3.store.get(t.id)).toBeUndefined();
    const handback = (h3.notes.get("dm:owner") ?? []).find((n) => n.includes('type="subsession-handback"'))!;
    for (let n = 1; n <= 6; n++) expect(handback).toContain(`END-${n}`);
  });

  it("says nothing extra when nothing of the owner's is pending", async () => {
    // It schedules a check-back and waits on it.
    const h = harness({}, working((turn, hh) => { hh.cron.set(turn.key, 1); }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    h.sdk.delete(t.sessionKey);
    const before = noticeNotes(h).length;
    // The check-back (not the owner's) wakes it into the missing conversation.
    h.service.onCronFire(t.sessionKey, "check CI");
    await flush();
    expect(h.store.get(t.id)?.status).toBe("failed");
    const failed = noticeNotes(h).slice(before);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("(kind: conversation_lost)");
    expect(failed[0]).not.toContain("check CI");
    expect((h.notes.get("dm:owner") ?? []).some((n) => n.includes('type="subsession-handback"'))).toBe(false);
    expect(h.store.get(t.id)?.handedBack).toBeUndefined();
    expect(h.notices).toEqual([]);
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
    const out = h.service.relay(t.id, "change course: use the other API", [], { interrupt: true });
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
    const out = h.service.relay(t.id, "check the logs too", [], { interrupt: true });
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
    expect(h.service.relay(t.id, "one more", [], { interrupt: true })).toMatchObject({ ok: true, interrupted: true });
    await flush();
    release();
    await flush();
    expect(h.turnStops).toEqual([t.sessionKey]);
    // The first turn completed as usual (its start delivered); the message got the next one.
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", startDelivered: true, failStreak: 0 });
    expect(h.turns[1].prompt).toContain("| one more");
    expect(h.turns[1].prompt).not.toContain("subsession-redelivery");
  });

  it("a stop the interrupt did not make is not read as one: it counts as a stopped turn, and the message still gets its turn", async () => {
    const h = harness();
    let stop!: () => void;
    const stoppedP = new Promise<void>((r) => { stop = r; });
    h.onStopTurn = () => false; // the interrupt found nothing (the owner's stop got there first)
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
    h.service.relay(t.id, "go another way", [], { interrupt: true });
    await flush();
    stop();
    await flush();
    // Input that arrived during a stopped turn gets a turn first, as for any stop.
    expect(h.turns[1].prompt).toContain("| go another way");
    expect(failStreakSeen).toBe(1);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });
});

describe("SubsessionService: a usage pause goes on by itself at its window's reset", () => {
  function clocked(h: Harness, start = Date.now()): { set: (t: number) => void; now: () => number } {
    let clock = start;
    (h.service as unknown as { deps: { now: () => number } }).deps.now = () => clock;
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

/** What the service holds of turns in flight: per turn, "turn" and each thing it has noted on it. */
function turnStateLeft(h: Harness): string[] {
  const inflight = (h.service as unknown as { inflight: Map<string, { interruptible: boolean; interrupted: boolean; notesUsed: Set<string>; panelRepeatsUsed: Set<number> }> }).inflight;
  return [...inflight.values()].flatMap((t) => [
    "turn",
    ...(t.interruptible ? ["interruptible"] : []),
    ...(t.interrupted ? ["interrupted"] : []),
    ...(t.notesUsed.size > 0 ? ["notesUsed"] : []),
    ...(t.panelRepeatsUsed.size > 0 ? ["panelRepeatsUsed"] : []),
  ]);
}

describe("SubsessionService: nothing of a turn is left once it ends (S8)", () => {
  const endings: Array<[string, () => TaskTurnOutcome]> = [
    ["ends well", () => ({ ok: true })],
    ["fails", () => ({ ok: false })],
    ["throws", () => { throw new Error("the turn runner broke"); }],
    ["is stopped", () => ({ ok: false, stopped: true })],
  ];
  for (const [name, end] of endings) {
    it(`a turn that ${name} leaves none of what the service kept for it`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      try {
        let during: string[] = [];
        const h = harness({ ownerMessages: "via-main" }, async (turn, hh) => {
          hh.service.noteToolUse(turn.key);
          if (hh.turns.length > 1) {
            hh.service.finish(turn.key, "done");
            return { ok: true };
          }
          // Words handed to the owning session: the turn remembers the note it wrote.
          expect((await hh.service.notify(turn.key, "halfway there")).ok).toBe(true);
          during = turnStateLeft(hh);
          return end();
        });
        h.service.start();
        spawn(h);
        await flush();
        expect(during).toEqual(["turn", "interruptible", "notesUsed"]);
        expect(turnStateLeft(h)).toEqual([]);
        // Whatever follows (a retry, the next turn) leaves nothing either.
        await vi.advanceTimersByTimeAsync(SETTLE_RETRY_MS * 2);
        await flush();
        expect(turnStateLeft(h)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("a turn stopped by an interrupt leaves no mark of the interrupt", async () => {
    let release!: (o: TaskTurnOutcome) => void;
    const h = harness({ ownerMessages: "via-main" }, (turn, hh) => {
      hh.service.noteToolUse(turn.key);
      if (hh.turns.length > 1) {
        hh.service.finish(turn.key, "done");
        return { ok: true };
      }
      return new Promise<TaskTurnOutcome>((resolve) => { release = resolve; });
    }, { stopTurn: async () => { release({ ok: false, stopped: true }); return true; } });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(turnStateLeft(h)).toEqual(["turn", "interruptible"]);
    expect(h.service.relay(t.id, "look at this first", [], { interrupt: true })).toMatchObject({ ok: true, interrupted: true });
    await flush();
    expect(h.turns.length).toBeGreaterThan(1);
    expect(turnStateLeft(h)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ownerMessages "direct" (legacy): a task's words and the harness's notices
// go straight to the owner's chat with an [id · title] prefix. Only what that
// mode alone does is here; everything both modes do is tested above in
// via-main, the default. Deleting "direct" deletes this block.
// ---------------------------------------------------------------------------
describe("direct mode (legacy)", () => {
  const direct = (cfg: Partial<SubsessionConfig> = {}, onTurn?: TurnHandler, deps?: Partial<SubsessionServiceDeps>): Harness => harness({ ownerMessages: "direct", ...cfg }, onTurn, deps);

  it("a harness notice goes straight to the chat, with an activity note so the owning session knows it was said", async () => {
    const h = direct();
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.turns[1].prompt).toContain('type="subsession-continue"');
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(h.notices).toHaveLength(1);
    expect(h.notes.get("dm:owner")?.some((n) => n.includes('type="subsession-activity"'))).toBe(true);
  });

  it("a finished task that could not answer: the notice to the chat, and what it was sent in a separate note with a wake", async () => {
    const h = direct({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("finished");
    h.onTurn = () => ({ ok: false });
    h.service.relay(t.id, "one more thing");
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", failStreak: 0, heldThrough: 1 });
    expect(h.notices.at(-1)?.text).toContain("Couldn't answer the message it was sent");
    // The durable copy: the owning session gets what the task was sent, as a note.
    const handed = h.notes.get("dm:owner")?.filter((n) => n.includes('type="subsession-unanswered"') && n.includes("one more thing"));
    expect(handed).toHaveLength(1);
    expect(h.wakes).toContain("dm:owner"); // and the owning session is woken to deal with it
  });

  it("keeps the input a turn answered when its send to the chat failed, and sends it again", async () => {
    let n = 0;
    const h = direct({}, async (turn, hh) => {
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
    h.sendFails = 1;
    h.service.relay(t.id, "what is the status?", said("yes"));
    await flush();
    // Turn 2's answer was lost: the relay stayed and turn 3 got it again.
    expect(h.turns).toHaveLength(3);
    expect(h.turns[2].prompt).toContain("what is the status?");
    expect(h.turns[2].prompt).toContain('name="answer"');
    expect(h.sent.map((m) => m.text).join()).toContain("answer 3");
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
  });

  it("keeps the input when the send of its answer throws, not only when it fails", async () => {
    let n = 0;
    const h = direct({}, async (turn, hh) => {
      n += 1;
      if (n === 1) { hh.service.noteToolUse(turn.key); hh.store.transition("s1", "stuck"); return { ok: true }; }
      const sent = await hh.service.notify(turn.key, `answer ${n}`);
      if (n === 2) expect(sent.ok).toBe(false);
      if (n >= 3) hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    h.sendThrows = 1;
    h.service.relay(t.id, "what is the status?", said("yes"));
    await flush();
    expect(h.turns).toHaveLength(3);
    expect(h.turns[2].prompt).toContain("what is the status?");
    expect(h.turns[2].prompt).toContain('name="answer"');
    // The words that never went out are quoted without the harness prefix, so a copy is not sent with two.
    expect(h.turns[2].prompt).toContain("answer 2");
    expect(h.turns[2].prompt).not.toContain("[s1 · Fix the bug] answer 2");
    expect(h.sent.map((m) => m.text).join()).toContain("answer 3");
  });

  it("sends a group task's words to that group's chat with the [id · title] prefix, not to a hardcoded owner key", async () => {
    const h = direct();
    h.service.start();
    const t = spawn(h, "group thing", "telegram:-100123");
    await flush();
    expect(h.notices.map((n) => n.to)).toEqual(["telegram:-100123"]);
    await h.service.notify(t.sessionKey, "need a decision");
    expect(h.sent).toEqual([{ parentKey: "telegram:-100123", text: "[s1 · group thing] need a decision" }]);
    expect(h.service.list("dm:owner")).toEqual([]);
    expect(h.service.parentKeyOf(t.sessionKey)).toBe("telegram:-100123");
  });

  it("a background turn while a driver turn's answer is still sending: what that turn carried is read", async () => {
    let n = 0;
    let release!: () => void;
    const h = direct({}, (turn, hh) => {
      n += 1;
      if (n === 1) { hh.service.noteToolUse(turn.key); hh.cron.set(turn.key, 1); return { ok: true }; }
      // Answers the owner in plain text: its fallback send is what is in flight.
      if (n === 2) return { ok: true, response: "on it" };
      return new Promise(() => {});
    });
    const deps = (h.service as unknown as { deps: { sendToScope: (k: string, t: string) => Promise<{ ok: boolean }> } }).deps;
    const send = deps.sendToScope;
    deps.sendToScope = (k, t) => new Promise((r) => { release = () => { void send(k, t).then(r); }; });
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "go on", said("go on"));
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(release).toBeDefined();
    // The driver's SDK turn is over; its result is not recorded yet. A
    // background turn now: "go on" was in the session's last turn, "also
    // the docs" never was.
    h.service.relay(t.id, "also the docs");
    expect(h.service.finish(t.sessionKey, "done")).toMatchObject({ ok: false, unread: 1 });
    release();
    await flush();
  });
  it("keeps the input when a send failed and a later send of OTHER words went out: that one answered something else", async () => {
    let n = 0;
    const h = direct({}, async (turn, hh) => {
      n += 1;
      if (n === 1) { hh.service.noteToolUse(turn.key); hh.store.transition("s1", "stuck"); return { ok: true }; }
      if (n === 2) {
        hh.sendFails = 1;
        expect((await hh.service.notify(turn.key, "the answer to your question")).ok).toBe(false);
        expect((await hh.service.notify(turn.key, "unrelated: tests are running")).ok).toBe(true);
        hh.service.noteToolUse(turn.key);
        return { ok: true };
      }
      await hh.service.notify(turn.key, "the answer to your question");
      hh.service.finish(turn.key, "done");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "what is the answer?", said("yes"));
    await flush();
    // The turn that lost its answer kept the input; the next one got it
    // again, shown the message that never went out.
    expect(h.turns).toHaveLength(3);
    expect(h.turns[2].prompt).toContain("what is the answer?");
    expect(h.turns[2].prompt).toContain('name="answer"');
    expect(h.turns[2].prompt).toContain("the answer to your question");
    expect(h.turns[2].prompt).not.toContain("unrelated: tests are running");
    // Quoted without the harness prefix, so a copy of it is not sent with two.
    expect(h.turns[2].prompt).not.toContain("[s1 · Fix the bug] the answer");
    expect(h.sent.map((m) => m.text).filter((x) => x.includes("the answer to your question"))).toHaveLength(1);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
  });
});
