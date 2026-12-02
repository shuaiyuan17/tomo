import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingNotesQueue } from "../src/agent/pending-notes-queue.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { closeSharedTomoDbs, sharedTomoDb } from "../src/db/index.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";
import { flush, subsessionHarness } from "./helpers/subsession-harness.js";

// ---------------------------------------------------------------------------
// The owner-ask path through the main session (ownerMessages "via-main"):
// task_ask puts a question note on the owning session's queue and makes the
// task wait on it. Both rows live in tomo.db and are written in ONE
// transaction. And a finished task's report: exactly one note, across a
// restart too. Real stores, no fakes for either half.
// ---------------------------------------------------------------------------

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-ask-tx-")); });
afterEach(() => { vi.restoreAllMocks(); closeSharedTomoDbs(); rmSync(dir, { recursive: true, force: true }); });

const dbPath = () => join(dir, "tomo.db");
const onDisk = () => makeSessionStore(join(dir, "sessions"), { dbPath: dbPath() }).getPendingNotes("dm:owner");
const askNotes = (notes: string[]) => notes.filter((n) => n.includes("asks the owner (task_ask)"));
const reportNotes = (notes: string[]) => notes.filter((n) => n.includes('type="subsession-report"'));

type Step = "ask" | "finish";

/** One process: real notes queue and task table over one tomo.db. `withdraw: false` stands in for a crash (no compensation runs). */
function world(step: Step, opts: { withdraw?: boolean } = {}) {
  const sessions = makeSessionStore(join(dir, "sessions"), { dbPath: dbPath() });
  const queue = new PendingNotesQueue(sessions);
  const store = new SubsessionStore(join(dir, "subsessions.json"), { dbPath: dbPath(), strictTransitions: true });
  const asked: Array<Promise<unknown>> = [];
  const h = subsessionHarness({
    path: join(dir, "subsessions.json"),
    store,
    cfg: { ownerMessages: "via-main" },
    onTurn: ({ key, prompt }, hh) => {
      hh.service.noteToolUse(key);
      if (step === "ask" && prompt.includes("subsession-start")) asked.push(hh.service.ask(key, "Merge it?"));
      if (step === "finish") hh.service.finish(key, "the report");
      return { ok: true };
    },
    deps: {
      queuePendingNote: (key, note) => queue.queueNote(key, note),
      queuePendingNoteWith: (key, note, also) => queue.queueNoteWith(key, note, also),
      withdrawPendingNote: (key, match) => (opts.withdraw === false ? false : queue.withdrawNote(key, match)),
      persistPendingNotes: (key) => queue.persistNow(key),
      hasPendingNote: (key, pred) => queue.hasNote(key, pred),
      hasSdkSession: () => false,
    },
  });
  h.service.recoverAtStartup();
  h.service.start();
  return { queue, store, service: h.service, asked };
}

describe("task_ask through the main session is one transaction", () => {
  it("commits the question note and the wait together", async () => {
    const w = world("ask");
    const { record } = w.service.spawn("dm:owner", { title: "t", brief: "b" }) as { record: { id: string } };
    await flush();
    await Promise.all(w.asked);
    const task = w.store.get(record.id)!;
    expect(task).toMatchObject({ status: "waiting", waitingOn: "owner" });
    const notes = askNotes(onDisk());
    expect(notes).toHaveLength(1);
    // The wait names the very note that holds the question.
    expect(notes[0]).toContain(task.askViaMain!.note!);
    w.service.stop();
  });

  it("a task write that fails takes the note back with it, with no compensation to run (a crash between the two)", async () => {
    const w = world("ask", { withdraw: false });
    const real = SubsessionStore.prototype.transition;
    vi.spyOn(SubsessionStore.prototype, "transition").mockImplementation(function (this: SubsessionStore, id, event, o) {
      // The process dies writing the wait: what was written before it must not stay.
      if (event === "ask") throw new Error("SQLITE_IOERR");
      return real.call(this, id, event, o);
    });
    const { record } = w.service.spawn("dm:owner", { title: "t", brief: "b" }) as { record: { id: string } };
    await flush();
    await Promise.allSettled(w.asked);
    expect(askNotes(onDisk())).toEqual([]);
    expect(askNotes(w.queue.peekNotes("dm:owner"))).toEqual([]);
    expect(w.store.get(record.id)?.askViaMain).toBeUndefined();
    w.service.stop();
  });

  it("a wait the guard refuses rolls the note back (nothing to withdraw)", async () => {
    const w = world("ask", { withdraw: false });
    const real = SubsessionStore.prototype.transition;
    vi.spyOn(SubsessionStore.prototype, "transition").mockImplementation(function (this: SubsessionStore, id, event, o) {
      if (event === "ask") return real.call(this, id, event, { ...o, guard: () => "input is pending that this turn does not carry" });
      return real.call(this, id, event, o);
    });
    w.service.spawn("dm:owner", { title: "t", brief: "b" });
    await flush();
    const results = await Promise.all(w.asked);
    expect(results[0]).toMatchObject({ ok: true, withdrawn: true });
    expect(askNotes(onDisk())).toEqual([]);
    w.service.stop();
  });
});

describe("task_finish: exactly one report note", () => {
  it("one note, and still one after a restart redelivers what it can", async () => {
    const first = world("finish");
    const { record } = first.service.spawn("dm:owner", { title: "t", brief: "b" }) as { record: { id: string } };
    await flush();
    expect(first.store.get(record.id)).toMatchObject({ status: "finished", reportDelivered: true });
    expect(reportNotes(onDisk())).toHaveLength(1);
    first.service.stop();

    // The next start: recovery looks at every finished task's report again.
    closeSharedTomoDbs();
    const next = world("finish");
    await flush();
    expect(reportNotes(onDisk())).toHaveLength(1);
    expect(next.store.get(record.id)?.reportDelivered).toBe(true);
    next.service.stop();
  });

  it("a crash between the note and the delivered mark leaves neither; the next start delivers one", async () => {
    const first = world("finish");
    const real = SubsessionStore.prototype.update;
    const spy = vi.spyOn(SubsessionStore.prototype, "update").mockImplementation(function (this: SubsessionStore, id, fn) {
      const probe = this.get(id);
      if (probe?.status === "finished" && !probe.reportDelivered) {
        const copy = structuredClone(probe);
        fn(copy);
        // The process dies writing the delivered mark.
        if (copy.reportDelivered) throw new Error("SQLITE_IOERR");
      }
      return real.call(this, id, fn);
    });
    const { record } = first.service.spawn("dm:owner", { title: "t", brief: "b" }) as { record: { id: string } };
    await flush();
    expect(reportNotes(onDisk())).toEqual([]);
    first.service.stop();
    spy.mockRestore();

    closeSharedTomoDbs();
    const next = world("finish");
    await flush();
    expect(reportNotes(onDisk())).toHaveLength(1);
    expect(next.store.get(record.id)?.reportDelivered).toBe(true);
    next.service.stop();
  });
});

describe("the shared connection", () => {
  it("the ask's note and wait run on one connection (no second writer to wait on)", () => {
    expect(sharedTomoDb(dbPath())).toBe(sharedTomoDb(dbPath()));
  });
});
