import { mkdtempSync } from "node:fs";
import { forgetTable, loseTableToBackup, readTableFile, writeTableFile } from "./helpers/subsession-table.js";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { flush, subsessionHarness, type TurnHandler } from "./helpers/subsession-harness.js";
import { EXTERNAL_WAIT_CHECK_MS, REGISTRY_RECHECK_MS } from "../src/agent/subsessions/service.js";
import { BACKGROUND_WAIT_MAX_MS, BACKGROUND_WAIT_REASON, CRON_RECHECK_MS } from "../src/agent/subsessions/check-backs.js";
import { ENDED_KEEP_MS, FINISHED_KEEP_MS } from "../src/agent/subsessions/table-upkeep.js";
import { REPORT_RETRY_MAX, REPORT_RETRY_MS } from "../src/agent/subsessions/report-delivery.js";
import { SETTLE_RETRY_MS } from "../src/agent/subsessions/turn-plan.js";
import { formatOwnerMessageEvent } from "../src/agent/subsessions/prompt.js";
import { PENDING_INPUT_MAX, PENDING_INPUT_OWNER_RESERVE, appendInput, HARNESS } from "../src/agent/subsessions/types.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";
import { dir, harness, messageNotes, noticeNotes, path, spawn, useTempTable, working, type Harness } from "./helpers/subsessions-service-harness.js";

useTempTable();

describe("SubsessionService: inputs are never lost", () => {
  // A new report's note and its delivered mark commit together
  // (subsessions-report-tx.test.ts). Only a report whose note is already
  // queued without the mark (left by an older Tomo) is marked on its own:
  // markReportDelivered, its retry, and markOwed.
  /** Process 1 delivers report 1; the record then loses the mark, as an older Tomo left it. The restarted process 2. */
  async function noteWithoutMark(onTurn?: TurnHandler) {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "report 1")));
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.stop();
    h.store.update(t.id, (r) => { r.reportDelivered = false; });
    const h2 = subsessionHarness({ path, onTurn, disk: h.disk, sdk: h.sdk, registry: h.registry });
    return { h2, t };
  }
  /** Only the write that marks report 1 delivered fails, the next `times` times. Returns how many failures are left. */
  function failMark(h: Harness, times: number): () => number {
    const update = h.store.update.bind(h.store);
    let fail = times;
    vi.spyOn(h.store, "update").mockImplementation((id, fn) => {
      const probe = { reportSeq: 1, reportDelivered: false } as SubsessionRecord;
      try { fn(probe); } catch { /* another update, which needs a whole record */ }
      if (probe.reportDelivered && fail > 0) { fail -= 1; throw new Error("disk full"); }
      return update(id, fn);
    });
    return () => fail;
  }
  const reportNotes = (h: Harness) => (h.notes.get("dm:owner") ?? []).filter((n) => n.includes('type="subsession-report"'));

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
      const { h2, t } = await noteWithoutMark();
      const left = failMark(h2, 1);
      h2.service.start();
      await flush();
      expect(left()).toBe(0);
      expect(h2.store.get(t.id)).toMatchObject({ status: "finished", reportDelivered: false });
      vi.advanceTimersByTime(REPORT_RETRY_MS);
      expect(h2.store.get(t.id)?.reportDelivered).toBe(true);
      // The note found was not written again; the mark alone was tried again: one note, and
      // wakes only for its session (start's unread-note wake and delivery's merge into one turn).
      expect(reportNotes(h2)).toHaveLength(1);
      expect(new Set(h2.messageWakes)).toEqual(new Set(["dm:owner"]));
      h2.service.stop();
      vi.restoreAllMocks();
      // The owning session read the note; a restart has nothing to deliver again.
      const h3 = harness();
      h3.service.start();
      await flush();
      expect(h3.notes.get("dm:owner") ?? []).toEqual([]);
      expect(h3.messageWakes).toEqual([]);
      h3.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an old note is already queued, its mark fails, another task_finish arrives: report 1 is noted once, report 2 delivered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
    for (const exhausted of [false, true]) {
      for (const read of [true, false]) {
        const { h2, t } = await noteWithoutMark();
        // The mark fails once, or through every retry (the service gives up on it).
        const left = failMark(h2, exhausted ? REPORT_RETRY_MAX + 1 : 1);
        h2.service.start();
        await flush();
        if (exhausted) vi.advanceTimersByTime(REPORT_RETRY_MS * REPORT_RETRY_MAX);
        expect(left()).toBe(0);
        expect(h2.store.get(t.id)).toMatchObject({ status: "finished", reportDelivered: false, reportSeq: 1 });
        // Before the mark's retry, the owner writes and the task finishes again;
        // report 1's note was read by then, or is still waiting.
        if (read) h2.notes.set("dm:owner", []);
        h2.onTurn = async (turn, hh) => { hh.service.noteToolUse(turn.key); hh.service.reopen(turn.key); hh.service.finish(turn.key, "report 2"); return { ok: true }; };
        expect(h2.service.ownerMessage("dm:owner", t.id, "one more thing")).toMatchObject({ ok: true });
        await flush();
        expect(h2.store.get(t.id)).toMatchObject({ status: "finished", reportSeq: 2, reportDelivered: true });
        const names = () => reportNotes(h2).map((n) => n.match(/name="([^"]+)"/)![1]);
        // Report 1 is never noted again: kept beside report 2 only while its note is unread.
        expect(names()).toEqual(read ? [`${t.id}#2`] : [`${t.id}#1`, `${t.id}#2`]);
        expect(h2.store.get(t.id)?.earlierReports).toEqual(read ? undefined : [{ seq: 1, text: "report 1", noted: true }]);
        // The old retry is gone with the new delivery: nothing marks or delivers later.
        vi.advanceTimersByTime(REPORT_RETRY_MS * 2);
        expect(names()).toEqual(read ? [`${t.id}#2`] : [`${t.id}#1`, `${t.id}#2`]);
        h2.service.stop();
        vi.restoreAllMocks();
        // Nor does a restart.
        const h3 = subsessionHarness({ path, disk: h2.disk });
        h3.service.start();
        await flush();
        expect(reportNotes(h3)).toHaveLength(read ? 1 : 2);
        h3.service.stop();
        forgetTable(path);
      }
    }
    } finally {
      vi.useRealTimers();
    }
  });

  it("an earlier report whose note was not written is delivered with the later one, and not twice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
    // 1: report 1's own write fails. 2: then the earlier report's note too, held in memory until a retry writes it.
    for (const fails of [1, 2]) {
      let n = 0;
      const h = harness({}, working((turn, hh) => {
        n += 1;
        if (n === 2) hh.service.reopen(turn.key);
        hh.service.finish(turn.key, `report ${n}`);
      }));
      h.noteWriteFails = 1;
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportDelivered: false });
      expect(reportNotes(h)).toEqual([]);
      // Before report 1's retry, the task finishes again.
      h.noteWriteFails = fails - 1;
      expect(h.service.relay(t.id, "one more thing").ok).toBe(true);
      await flush();
      if (fails === 2) {
        expect(h.store.get(t.id)).toMatchObject({ reportSeq: 2, reportDelivered: false, earlierReports: [{ seq: 1, text: "report 1" }] });
        vi.advanceTimersByTime(REPORT_RETRY_MS);
      }
      expect(h.store.get(t.id)).toMatchObject({ reportSeq: 2, reportDelivered: true, earlierReports: [{ seq: 1, text: "report 1", noted: true }] });
      const names = (hh: Harness) => reportNotes(hh).map((x) => x.match(/name="([^"]+)"/)![1]);
      expect(names(h)).toEqual([`${t.id}#1`, `${t.id}#2`]);
      expect(h.disk.get("dm:owner")?.filter((x) => x.includes('type="subsession-report"'))).toHaveLength(2);
      // Every retry left runs out with nothing more to write.
      vi.advanceTimersByTime(REPORT_RETRY_MS * (REPORT_RETRY_MAX + 1));
      expect(names(h)).toEqual([`${t.id}#1`, `${t.id}#2`]);
      expect(h.messageWakes).toEqual(["dm:owner"]);
      h.service.stop();
      // A restart delivers neither again.
      const h2 = subsessionHarness({ path, disk: h.disk });
      h2.service.start();
      await flush();
      expect(names(h2)).toEqual([`${t.id}#1`, `${t.id}#2`]);
      h2.service.stop();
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
      // One turn: "continue" turns could only poll, and three of them would
      // pause the task for no progress while its work ran.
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

  it("a record that says only by its reason that it waits on background work is woken after a restart", async () => {
    const h0 = harness({}, working((turn, hh) => { hh.background.add(turn.key); }));
    h0.service.start();
    const t = spawn(h0);
    await flush();
    h0.store.update(t.id, (r) => { delete r.waitingWithBackgroundWork; });
    expect(h0.store.get(t.id)).toMatchObject({ status: "waiting", waitingReason: BACKGROUND_WAIT_REASON });
    h0.service.stop();
    const h1 = subsessionHarness({ path, onTurn: working((turn, hh) => hh.service.finish(turn.key, "ok")), disk: h0.disk, sdk: h0.sdk, registry: h0.registry });
    h1.service.start();
    await flush();
    expect(h1.turns).toHaveLength(1);
    expect(h1.turns[0].prompt).toContain("no longer running");
    h1.service.stop();
  });

  describe("waiting on a check-back while its own background work runs", () => {
    const timers = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const;
    /** Turn 1 schedules a check-back and leaves background work running; later turns only work. */
    const parkWithBoth = () => {
      let calls = 0;
      return working((turn, hh) => {
        calls += 1;
        if (calls > 1) return;
        hh.cron.set(turn.key, 1);
        hh.background.add(turn.key);
      });
    };
    /** Process 2 on the same table: the check-back is still scheduled, no background work is left. */
    const restarted = (h0: Harness, key: string, onTurn: TurnHandler = working()) => {
      h0.service.stop();
      const h = subsessionHarness({ path, onTurn, disk: h0.disk, sdk: h0.sdk, registry: h0.registry });
      h.cron.set(key, 1);
      return h;
    };
    const waitingOnBoth = { status: "waiting", waitingOn: "external", waitingReason: "waiting for its scheduled check-back", waitingWithBackgroundWork: true };

    it("is woken once after a restart, which ended the work, and then waits on its check-back alone", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        const h0 = harness({}, parkWithBoth());
        h0.service.start();
        const t = spawn(h0);
        await flush();
        expect(h0.store.get(t.id)).toMatchObject(waitingOnBoth);
        const h1 = restarted(h0, t.sessionKey);
        h1.service.start();
        await flush();
        expect(h1.turns).toHaveLength(1);
        expect(h1.turns[0].prompt).toContain("no longer running");
        expect(h1.cron.get(t.sessionKey)).toBe(1);
        expect(h1.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
        expect(h1.store.get(t.id)?.waitingWithBackgroundWork).toBeUndefined();
        vi.advanceTimersByTime(3 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h1.turns).toHaveLength(1);
        const h2 = restarted(h1, t.sessionKey);
        h2.service.start();
        await flush();
        expect(h2.turns).toHaveLength(0);
        h2.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is not woken again after a restart when the work had already reported", async () => {
      const h0 = harness({}, parkWithBoth());
      h0.service.start();
      const t = spawn(h0);
      await flush();
      h0.background.delete(t.sessionKey);
      h0.service.onBackgroundReport(t.sessionKey);
      await flush();
      expect(h0.turns).toHaveLength(2);
      const h1 = restarted(h0, t.sessionKey);
      h1.service.start();
      await flush();
      expect(h1.turns).toHaveLength(0);
      expect(h1.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
      h1.service.stop();
    });

    it("is left to its check-back after a restart when its record has no mark (no work ran, or an older record)", async () => {
      const h0 = harness({}, parkWithBoth());
      h0.service.start();
      const t = spawn(h0);
      await flush();
      h0.store.update(t.id, (r) => { delete r.waitingWithBackgroundWork; });
      const h1 = restarted(h0, t.sessionKey);
      h1.service.start();
      await flush();
      expect(h1.turns).toHaveLength(0);
      h1.service.stop();
    });

    it("sleeps until its check-back after a restart it asked for itself", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        const park = parkWithBoth();
        const h0 = harness({}, (turn, hh) => { hh.service.onRestartClaimed(turn.key); return park(turn, hh); });
        h0.service.start();
        const t = spawn(h0);
        await flush();
        expect(h0.store.get(t.id)).toMatchObject({ ...waitingOnBoth, restartRequested: true });
        const h1 = restarted(h0, t.sessionKey);
        h1.service.start();
        await flush();
        vi.advanceTimersByTime(2 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h1.turns).toHaveLength(0);
        expect(h1.service.onCronFire(t.sessionKey, "look at CI")).toBe(true);
        await flush();
        expect(h1.turns).toHaveLength(1);
        expect(h1.turns[0].prompt).toContain("look at CI");
        h1.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is woken as missing its check-back when that is gone while the work still runs", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        const h = harness({}, parkWithBoth());
        h.service.start();
        const t = spawn(h);
        await flush();
        h.cron.set(t.sessionKey, 0);
        vi.advanceTimersByTime(EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(2);
        expect(h.turns[1].prompt).toContain("check-back is missing");
        h.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is never marked on a backend that knows of no background work", async () => {
      const h0 = harness({}, parkWithBoth(), { hasBackgroundWork: undefined });
      h0.service.start();
      const t = spawn(h0);
      await flush();
      expect(h0.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
      expect(h0.store.get(t.id)?.waitingWithBackgroundWork).toBeUndefined();
      const h1 = restarted(h0, t.sessionKey);
      h1.service.start();
      await flush();
      expect(h1.turns).toHaveLength(0);
      h1.service.stop();
    });

    it.each(["a question", "a pause"])("stays with the owner after a restart once it waits for them (%s)", async (kind) => {
      const h0 = harness({}, parkWithBoth());
      h0.service.start();
      const t = spawn(h0);
      await flush();
      if (kind === "a question") {
        // Asked from a background turn, while it waited.
        h0.service.ask(t.sessionKey, "Which branch?");
      } else {
        h0.onTurn = (turn) => { h0.background.add(turn.key); return { ok: false, stopped: true }; };
        h0.service.relay(t.id, "look again");
        await flush();
        expect(h0.store.get(t.id)?.pausedBy).toMatchObject({ kind: "stopped_by_owner" });
      }
      expect(h0.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
      expect(h0.store.get(t.id)?.waitingWithBackgroundWork).toBeUndefined();
      const h1 = restarted(h0, t.sessionKey);
      h1.service.start();
      await flush();
      expect(h1.turns).toHaveLength(0);
      expect(h1.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
      h1.service.stop();
    });

    it("is left alone while the work runs, past an hour too, and while the turn with its report runs", async () => {
      vi.useFakeTimers({ toFake: [...timers, "Date"] });
      try {
        const h = harness({}, parkWithBoth());
        h.service.start();
        const t = spawn(h);
        await flush();
        vi.advanceTimersByTime(BACKGROUND_WAIT_MAX_MS + 2 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(1);
        // The work ended and the CLI's own turn is telling the task so.
        h.background.delete(t.sessionKey);
        h.inFlight = true;
        vi.advanceTimersByTime(EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(1);
        expect(h.store.get(t.id)).toMatchObject(waitingOnBoth);
        h.inFlight = false;
        h.service.onBackgroundReport(t.sessionKey);
        await flush();
        expect(h.turns).toHaveLength(2);
        expect(h.turns[1].prompt).toContain("reported back");
        expect(h.turns[1].prompt).not.toContain("no longer running");
        h.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is woken within the check interval when the work is gone without a report while Tomo runs", async () => {
      vi.useFakeTimers({ toFake: [...timers] });
      try {
        const h = harness({}, parkWithBoth());
        h.service.start();
        const t = spawn(h);
        await flush();
        h.background.delete(t.sessionKey);
        vi.advanceTimersByTime(EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(2);
        expect(h.turns[1].prompt).toContain("no longer running");
        vi.advanceTimersByTime(3 * EXTERNAL_WAIT_CHECK_MS);
        await flush();
        expect(h.turns).toHaveLength(2);
        h.service.stop();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("a task cut short in a turn with background work running gets its turn after a restart", async () => {
    const h0 = harness({}, (turn, hh) => { hh.cron.set(turn.key, 1); hh.background.add(turn.key); return new Promise(() => {}); });
    h0.service.start();
    const t = spawn(h0);
    await flush();
    expect(h0.store.get(t.id)?.status).toBe("active");
    h0.service.stop();
    const h1 = subsessionHarness({ path, onTurn: working(), disk: h0.disk, sdk: h0.sdk, registry: h0.registry });
    h1.cron.set(t.sessionKey, 1);
    h1.service.start();
    await flush();
    expect(h1.turns).toHaveLength(1);
    h1.service.stop();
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

  it("still says a turn's inputs may have been seen after a restart, when its result could not be written and a pause followed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-11-01T00:00:00Z") });
    try {
      let failNext = false;
      const h = harness({}, working(() => { failNext = true; }));
      const realUpdate = h.store.update.bind(h.store);
      h.store.update = ((...args: Parameters<typeof realUpdate>) => {
        if (failNext) { failNext = false; throw new Error("disk full"); }
        return realUpdate(...args);
      }) as typeof realUpdate;
      h.service.start();
      const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
      h.registry.add(t.sessionKey);
      h.sdk.add(t.sessionKey);
      h.service.relay(t.id, "the owner's ask");
      h.service.schedule();
      await flush();
      expect(h.turns).toHaveLength(1);
      // The retry finds the usage window at its limit: the task pauses holding the input.
      h.quota = { window: "five_hour", percent: 95, resetsAt: Date.now() + SETTLE_RETRY_MS + 60_000 };
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(h.turns).toHaveLength(1);
      expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "quota" }, seenThrough: 1 });
      h.service.stop();
      // Restarted; once the window resets the task goes on, told it may have acted on the input already.
      const h2 = harness({}, working((turn, hh) => hh.service.finish(turn.key, "ok")));
      h2.registry.add(t.sessionKey);
      h2.sdk.add(t.sessionKey);
      h2.service.start();
      vi.advanceTimersByTime(10 * 60_000);
      await flush();
      expect(h2.turns).toHaveLength(1);
      expect(h2.turns[0].prompt).toContain("the owner's ask");
      expect(h2.turns[0].prompt).toContain('type="subsession-redelivery"');
      h2.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pause marks nothing seen that no turn carried", async () => {
    const h = harness({}, working((turn, hh) => {
      // Arrives during the turn, which does not carry it; the next turn is gated.
      hh.service.relay("s1", "a later note");
      hh.quota = 95;
    }));
    h.service.start();
    spawn(h);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get("s1")).toMatchObject({ status: "waiting", pausedBy: { kind: "quota" }, heldThrough: 1, seenThrough: 0 });
    h.service.stop();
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

  function seed(h: Harness, state: "active" | "finished", patch?: (s: SubsessionStore, id: string) => void): string {
    const t = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    h.store.transition(t.id, "start");
    h.store.update(t.id, (r) => { r.startDelivered = true; });
    // A completed turn left an SDK conversation behind.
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
    expect(h.service.ownerMessage("dm:owner", "s2", "while starting").ok).toBe(true);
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
    expect(h.messageWakes).toEqual([]);
    h.service.start();
    expect(h.messageWakes).toEqual(["dm:owner"]);
  });

  it("does no destructive cleanup of a task restored from a backup, on this start or the next", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const h0 = harness();
    const id = seed(h0, "finished", (s, i) => s.update(i, (r) => { r.reportDelivered = true; r.endedAt = Date.now() - FINISHED_KEEP_MS - DAY; }));
    loseTableToBackup(path, "{broken"); // the backup says finished 8 days ago; the lost primary had reopened it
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
    // task:s2 is a task the lost table had (open, or waiting on the owner); the backup does not know it.
    loseTableToBackup(path, "{broken");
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
    h.service["deps"].unlinkRegistryEntry = () => { throw new Error("disk full"); };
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

  it("still owes a continue turn when it finished and reopened in a turn whose result could not be written, and the task queued behind it starts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let failNext = false;
      let n = 0;
      const h = harness({ maxRunning: 1 }, working((turn, hh) => {
        if (turn.key !== "task:s1") { hh.service.finish(turn.key, "other done"); return; }
        n += 1;
        if (n === 2) {
          // A continue with no input: task_finish, then task_reopen, in the same turn.
          expect(hh.service.finish(turn.key, "report 1").ok).toBe(true);
          expect(hh.service.reopen(turn.key).ok).toBe(true);
          failNext = true;
        }
        if (n === 3) hh.service.finish(turn.key, "report 2");
      }));
      const realUpdate = h.store.update.bind(h.store);
      h.store.update = ((...args: Parameters<typeof realUpdate>) => {
        if (failNext) { failNext = false; throw new Error("disk full"); }
        return realUpdate(...args);
      }) as typeof realUpdate;
      h.service.start();
      const t = spawn(h);
      await flush();
      expect(h.turns).toHaveLength(2);
      expect(h.store.get(t.id)).toMatchObject({ status: "active", pendingInput: [] });
      const behind = spawn(h, "Next");
      expect(h.store.get(behind.id)?.status).toBe("queued");
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
      await flush();
      expect(h.turns[2]).toMatchObject({ key: t.sessionKey });
      expect(h.turns[2].prompt).toContain('type="subsession-continue"');
      expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportSeq: 2 });
      // The slot it held is free: the task queued behind it ran.
      expect(h.store.get(behind.id)?.status).toBe("finished");
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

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
    h.service.ownerMessage("dm:owner", t.id, "status?");
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
    // Handed over once (the retry), and the failed first attempt left nothing behind.
    expect(messageNotes(h).filter((n) => n.includes("status: halfway"))).toHaveLength(1);
    expect(messageNotes(h).filter((n) => n.includes("progress"))).toEqual([]);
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
    h.service.ownerMessage("dm:owner", t.id, "what is the answer?");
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
      const readable = h.service["deps"];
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
      const h = subsessionHarness({ path: join(own, "subsessions.json"), onTurn: () => ({ ok: true }) });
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
    h.store.update(id, (r) => { r.pausedBy = { kind: "budget" }; });
    return { h, id, sessionKey };
  };

  it("stops holding main-session notes and check-backs short of the limit, so the owner's message still wakes it", async () => {
    const { h, id, sessionKey } = await waitingOnOwner();
    for (let i = 0; h.store.get(id)!.pendingInput.length < PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE; i++) {
      expect(h.service.relay(id, `note ${i}`)).toMatchObject({ ok: true, held: true });
    }
    expect(h.service.relay(id, "one more note")).toMatchObject({ ok: false });
    expect(h.service.onCronFire(sessionKey, "check on it")).toBe(false);
    expect(h.store.get(id)!.pendingInput).toHaveLength(PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE);
    // The owner's own word still fits, and wakes it.
    expect(h.service.ownerMessage("dm:owner", id, "go ahead").ok).toBe(true);
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(id)?.status).toBe("finished");
  });

  it("takes the owner's word even with the queue already full when it started waiting", async () => {
    const { h, id } = await waitingOnOwner();
    h.store.update(id, (r) => { while (r.pendingInput.length < PENDING_INPUT_MAX) appendInput(r, `earlier ${r.pendingInput.length}`, HARNESS); });
    expect(h.service.relay(id, "a note")).toMatchObject({ ok: false });
    expect(h.service.ownerMessage("dm:owner", id, "go ahead", { messageId: "m1" })).toMatchObject({ ok: true });
    expect(h.store.get(id)!.pendingInput).toHaveLength(PENDING_INPUT_MAX + 1);
    await flush();
    expect(h.turns).toHaveLength(1);
    h.service.stop();
  });

  it("takes the owner's /s message too", async () => {
    const { h, id } = await waitingOnOwner();
    while (h.store.get(id)!.pendingInput.length < PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE) expect(h.service.relay(id, `n${h.store.get(id)!.pendingInput.length}`).ok).toBe(true);
    expect(h.service.ownerMessage("dm:owner", id, "go", { messageId: "m1" })).toMatchObject({ ok: true });
    await flush();
    expect(h.turns).toHaveLength(1);
  });
});
