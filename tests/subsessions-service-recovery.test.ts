import { forgetTable, loseTableToBackup, readTableFile, writeTableFile } from "./helpers/subsession-table.js";
import { describe, expect, it, vi } from "vitest";
import { flush } from "./helpers/subsession-harness.js";
import { ENDED_KEEP_MS, FINISHED_KEEP_MS, MAX_INTERRUPT_STREAK } from "../src/agent/subsessions/table-upkeep.js";
import { SETTLE_RETRY_MS } from "../src/agent/subsessions/turn-plan.js";
import { type TaskTurnOutcome } from "../src/agent/subsessions/service-types.js";
import { appendInput, HARNESS } from "../src/agent/subsessions/types.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { harness, noticeNotes, path, spawn, useTempTable, working, type Harness, isNoticeNote } from "./helpers/subsessions-service-harness.js";

useTempTable();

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

  it("keeps a task waiting for the owner across a restart when it asked in an answer turn that completed after its first turn was cut short", async () => {
    // The first turn called task_finish and a crash cut it short; after the
    // restart the turn answering a note completed, reopening and asking.
    const h = harness({}, async (turn, hh) => {
      await hh.service.reopen(turn.key);
      await hh.service.ask(turn.key, "which one?");
      return { ok: true };
    });
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.transition(t.id, "start");
    h.store.transition(t.id, "finish", { patch: (r) => { r.report = "R"; r.reportDelivered = true; } });
    h.store.update(t.id, (r) => { appendInput(r, "a note from the main session", HARNESS); });
    h.registry.add(t.sessionKey);
    h.sdk.add(t.sessionKey);
    h.service.start();
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pendingInput: [], startDelivered: true });
    h.service.stop();
    // The process restarts: the completed wait stands, and no turn runs.
    const h2 = harness();
    h2.registry.add(t.sessionKey);
    h2.sdk.add(t.sessionKey);
    h2.service.start();
    await flush();
    expect(h2.turns).toHaveLength(0);
    expect(h2.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", interruptStreak: 0 });
    expect(h2.store.get(t.id)?.askViaMain?.text).toBe("which one?");
    h2.service.stop();
  });

  it("wakes the owning session again at start for a delivered report whose note is still unread", () => {
    const h = harness();
    seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    h.notes.set("dm:owner", ['<tomo-event type="subsession-report" name="s1#1" ts="x">R</tomo-event>']);
    h.service.start();
    expect(h.messageWakes).toEqual(["dm:owner"]);
    expect(h.notes.get("dm:owner")).toHaveLength(1);
  });

  it("does not wake for a delivered report the owning session already read", () => {
    const h = harness();
    seed(h, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    h.service.start();
    expect(h.messageWakes).toEqual([]);
  });

  it("never unlinks orphans of a table recovered from an older backup, on this start or the next", async () => {
    const h0 = harness();
    seed(h0, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; }));
    loseTableToBackup(path, "{broken"); // the backup knows s1 only; the lost primary also knew s2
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
    expect(h.messageWakes).toEqual(["dm:owner", "dm:owner"]);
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
    expect(h.service.ownerMessage("dm:owner", t.id, "use the staging database, not prod").ok).toBe(true);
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
    expect(h.service.ownerMessage("dm:owner", t.id, long(6)).ok).toBe(true);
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

/** What the service holds of turns in flight: per turn, "turn" and each thing it has noted on it. */
function turnStateLeft(h: Harness): string[] {
  return h.service["runtimes"].turns().flatMap((t) => [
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
        const h = harness({}, async (turn, hh) => {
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
    const h = harness({}, (turn, hh) => {
      hh.service.noteToolUse(turn.key);
      if (hh.turns.length > 1) {
        hh.service.finish(turn.key, "done");
        return { ok: true };
      }
      return new Promise<TaskTurnOutcome>((resolve) => { release = resolve; });
    }, { stopTurn: async () => { release({ ok: false, stopped: true }); return "stopped" as const; } });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(turnStateLeft(h)).toEqual(["turn", "interruptible"]);
    expect(h.service.relay(t.id, "look at this first", { interrupt: true })).toMatchObject({ ok: true, interrupted: true });
    await flush();
    expect(h.turns.length).toBeGreaterThan(1);
    expect(turnStateLeft(h)).toEqual([]);
  });
});
