import { afterEach, describe, expect, it, vi } from "vitest";
import { activeSubsessions, askingSubsessions, railSubsessionSplit, canRetrySend, planStepLook, showableTime, updateText, pendingFor, updatePending, isOpenSubsession, subsessionState, subsessionStateLabel, isWorkingState, subsessionsRefreshMs, SUBSESSIONS_BACKGROUND_REFRESH_MS, msToNextLocalDay, startOfLocalDay, todaysSubsessions, watchLocalDay, withListBackground, tokenCount, contextReading, compactionSizes, compactionText, contextIsHigh, shownContext } from "../web/src/subsessions.js";
import type { WebSubsession, WebSubsessionDetail } from "../src/web/protocol.js";

const task = (extra: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s1", title: "T", status: "active", working: false,
  createdAt: 0, lastActivityAt: 0, activeMs: 0, revision: 0, writable: true, ...extra });
const detail = (extra: Partial<WebSubsessionDetail> = {}): WebSubsessionDetail => ({ ...task(), brief: "Do it.", conversation: [], ...extra });

describe("sub-sessions in the Tasks rail", () => {
  it("moves the step in progress only while the task is working, and holds it still while it waits", () => {
    expect(planStepLook("in_progress", true)).toBe("running");
    expect(planStepLook("in_progress", false)).toBe("paused");
    expect(planStepLook("pending", true)).toBe("pending");
    expect(planStepLook("left", true)).toBe("left");
    const waiting = (waitingOn: "owner" | "external") => isWorkingState(subsessionState({ status: "waiting", waitingOn, working: false }));
    expect(planStepLook("in_progress", waiting("owner"))).toBe("paused");
    expect(planStepLook("in_progress", waiting("external"))).toBe("paused");
    expect(planStepLook("in_progress", isWorkingState(subsessionState({ status: "active", working: true })))).toBe("running");
    // Waiting on something external while its own background work runs: that work is running, so it moves, as the header does.
    expect(planStepLook("in_progress", isWorkingState(subsessionState({ status: "waiting", waitingOn: "external", working: false, background: true })))).toBe("running");
    // Active between turns: no turn runs, so it holds still.
    expect(planStepLook("in_progress", isWorkingState(subsessionState({ status: "active", working: false })))).toBe("paused");
  });

  it("shows a time only when a Date can hold it", () => {
    expect(showableTime(Date.UTC(2026, 10, 25))).toBe(true);
    expect(showableTime(1e20)).toBe(false);
    expect(showableTime(Number.NaN)).toBe(false);
  });

  it("says what a task is doing: working only with a turn running, and when it waits on the owner", () => {
    expect(subsessionState(task({ working: true }))).toBe("working");
    expect(subsessionState(task())).toBe("active");
    expect(subsessionState(task({ status: "waiting", waitingOn: "owner" }))).toBe("waitingOwner");
    expect(subsessionState(task({ status: "waiting", waitingOn: "external" }))).toBe("waiting");
    expect(subsessionState(task({ status: "finished" }))).toBe("finished");
    expect(subsessionState(task({ status: "finished", ownerAction: "Merge PR #3" }))).toBe("needsYou");
    expect(subsessionStateLabel(task({ status: "finished", ownerAction: "Merge PR #3" }))).toBe("Needs you");
    expect(isOpenSubsession(task({ status: "finished", ownerAction: "Merge PR #3" }))).toBe(true);
    expect(isOpenSubsession(task({ status: "finished" }))).toBe(false);
    expect(subsessionStateLabel(task({ status: "waiting", waitingOn: "owner" }))).toBe("Waiting for you");
    expect(subsessionStateLabel(task({ working: true }))).toBe("Working");
  });

  it("shows a task whose command waits for memory as that, among those at work", () => {
    const held = task({ working: true, waitingForMemory: true });
    expect([subsessionState(held), subsessionStateLabel(held), isWorkingState(subsessionState(held))]).toEqual(["memory", "Waiting for memory", true]);
    expect(subsessionState(task({ waitingForMemory: true }))).toBe("active");
    // The list alone says so: an older detail read does not bring it back.
    expect(withListBackground(detail({ working: true, waitingForMemory: true }), task({ working: true }))).not.toHaveProperty("waitingForMemory");
  });

  it("shows a task whose background work still runs as working, not waiting", () => {
    const bg = task({ status: "waiting", waitingOn: "external", background: true });
    expect(subsessionState(bg)).toBe("background");
    expect(isWorkingState(subsessionState(bg))).toBe(true);
    expect(subsessionStateLabel(bg)).toBe("Waiting on background work");
    expect(isWorkingState(subsessionState(task({ status: "waiting", waitingOn: "external" })))).toBe(false);
    // Waiting on the owner is never hidden behind background work.
    expect(subsessionState(task({ status: "waiting", waitingOn: "owner", background: true }))).toBe("waitingOwner");
    expect(activeSubsessions([bg, task({ id: "s2", status: "waiting", waitingOn: "external" })])).toBe(1);
  });

  it("re-reads the list while a task waits on something external, since its background work changes no record", () => {
    const bg = task({ status: "waiting", waitingOn: "external", background: true });
    expect(subsessionsRefreshMs({ available: true, tasks: [task(), bg] })).toBe(SUBSESSIONS_BACKGROUND_REFRESH_MS);
    // Waiting on something external without it: background work may start (a report turn), so it is read again too.
    expect(subsessionsRefreshMs({ available: true, tasks: [task(), task({ id: "s2", status: "waiting", waitingOn: "external" })] })).toBe(SUBSESSIONS_BACKGROUND_REFRESH_MS);
    expect(subsessionsRefreshMs({ available: true, tasks: [task(), task({ id: "s2", status: "waiting", waitingOn: "owner" }), task({ id: "s3", status: "finished" })] })).toBeUndefined();
    expect(subsessionsRefreshMs({ available: false, tasks: [] })).toBeUndefined();
  });

  it("takes background from the list alone when an opened task is shown", () => {
    const summary = task({ status: "waiting", waitingOn: "external" });
    const shown = withListBackground(detail({ status: "waiting", waitingOn: "external", background: true }), summary);
    expect(shown).not.toHaveProperty("background");
    expect(subsessionState(shown)).toBe("waiting");
    expect(withListBackground(detail(), { ...summary, background: true }).background).toBe(true);
    expect(withListBackground(undefined, summary)).toEqual(summary);
    // Marked done: the list no longer says Needs you, and an older detail read does not bring it back.
    const done = withListBackground(detail({ status: "finished", ownerAction: "Merge PR #3", reportSeq: 2 }), task({ status: "finished" }));
    expect(done).not.toHaveProperty("ownerAction");
    expect(done).not.toHaveProperty("reportSeq");
    expect(subsessionState(done)).toBe("finished");
  });

  it("words an update: the task's own line, or the milestone's name", () => {
    expect(updateText({ at: 1, kind: "update", text: "Chose B" })).toBe("Chose B");
    expect(updateText({ at: 1, kind: "update", text: "C was not needed", plan: true })).toBe("Plan changed: C was not needed");
    expect(updateText({ at: 1, kind: "milestone", milestone: "waitingOwner" })).toBe("Waiting for you");
    expect(updateText({ at: 1, kind: "milestone", milestone: "started" })).toBe("Started");
    expect(updateText({ at: 1, kind: "milestone", milestone: "cancelled", reason: "not needed" })).toBe("Cancelled: not needed");
    // A milestone this page does not know (a newer daemon) shows nothing rather than a raw key.
    expect(updateText({ at: 1, kind: "milestone", milestone: "teleported" as never })).toBe("");
  });

  it("counts only running tasks on the Tasks button", () => {
    expect(activeSubsessions([task(), task({ id: "s2", status: "waiting" }), task({ id: "s3", status: "finished" }), task({ id: "s4", status: "queued" })])).toBe(1);
    expect(isOpenSubsession(task({ status: "queued" }))).toBe(true);
    expect(isOpenSubsession(task({ status: "cancelled" }))).toBe(false);
  });

  it("lists the groups' tasks with the owner's, by state: what asks the owner under Needs you, old ended ones folded; the topbar counts those at work as the list has them", () => {
    const group = { sessionId: "g" };
    const tasks = [
      task({ id: "s1" }),
      task({ id: "s2", group }),
      task({ id: "s3", group, status: "waiting", waitingOn: "owner", ask: "Which?" }),
      task({ id: "s4", status: "finished", ownerAction: "Merge it", reportSeq: 1 }),
      // Ended long ago: under "earlier", whoever's.
      task({ id: "s5", status: "finished", endedAt: 1, lastActivityAt: 1 }),
      task({ id: "s6", group, status: "finished", endedAt: 1, lastActivityAt: 1 }),
    ];
    const split = railSubsessionSplit(tasks, Date.now());
    const ids = (list: WebSubsession[]) => list.map((t) => t.id);
    expect(ids(split.asking)).toEqual(["s3", "s4"]);
    expect(ids(split.working)).toEqual(["s1", "s2"]);
    expect(split.done).toEqual([]);
    expect(ids(split.earlier)).toEqual(["s5", "s6"]);
    expect(activeSubsessions(tasks)).toBe(2);
    expect(askingSubsessions(tasks)).toBe(2);
  });

  it("keeps messages on their way outside the chat view, so leaving the chat loses none", () => {
    updatePending("s7", (old) => [...old, { requestId: "r1", text: "go", state: "failed", error: "network" }]);
    // A later view of the same task finds it, with the request id a retry reuses.
    expect(pendingFor("s7")).toEqual([{ requestId: "r1", text: "go", state: "failed", error: "network" }]);
    expect(pendingFor("s8")).toEqual([]);
    updatePending("s7", () => []);
    expect(pendingFor("s7")).toEqual([]);
  });

  it("offers a retry for any failed send except to a task that ended or is gone, or of a secret to a cloud task", () => {
    for (const error of ["network", "subsessions_unavailable", "subsession_inbox_full", undefined]) expect(canRetrySend(error)).toBe(true);
    for (const error of ["subsession_ended", "subsession_not_found", "subsession_secret"]) expect(canRetrySend(error)).toBe(false);
  });
  describe("only today's ended sub-sessions are listed until the earlier ones are asked for", () => {
    // Times are built on the machine's own clock, as the browser reads them: the test holds in any time zone.
    const at = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 10, day, hour, minute, second).getTime();
    const now = at(27, 15);
    const ids = (list: readonly WebSubsession[]) => list.map((t) => t.id);
    const ended = (id: string, status: "finished" | "cancelled" | "failed", when: number, extra: Partial<WebSubsession> = {}) =>
      task({ id, status, writable: false, createdAt: when - 60_000, lastActivityAt: when, endedAt: when, ...extra });

    it("lists what ended today, whatever its state, and holds back what ended before today", () => {
      const list = [ended("s1", "finished", at(27, 9)), ended("s2", "cancelled", at(27, 0)), ended("s3", "failed", at(27, 14)),
        ended("s4", "finished", at(26, 23, 59)), ended("s5", "cancelled", at(26, 10)), ended("s6", "failed", at(25, 10))];
      const view = todaysSubsessions(list, now);
      expect(ids(view.shown)).toEqual(["s1", "s2", "s3"]);
      expect(ids(view.earlier)).toEqual(["s4", "s5", "s6"]);
    });

    it("never holds back a task that is still open, or a finished one that needs the owner, however old", () => {
      const old = at(25, 10);
      const list = [task({ id: "s1", status: "active", working: true, createdAt: old, lastActivityAt: old }),
        task({ id: "s2", status: "queued", createdAt: old, lastActivityAt: old }),
        task({ id: "s3", status: "waiting", waitingOn: "owner", createdAt: old, lastActivityAt: old }),
        task({ id: "s4", status: "waiting", waitingOn: "external", createdAt: old, lastActivityAt: old }),
        ended("s5", "finished", old, { ownerAction: "Merge PR #3", reportSeq: 1 }),
        ended("s6", "finished", old)];
      const view = todaysSubsessions(list, now);
      expect(ids(view.shown)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
      expect(ids(view.earlier)).toEqual(["s6"]);
    });

    it("loses none: opened, the earlier ones follow today's, each part in the order given", () => {
      const list = [task({ id: "s1", createdAt: at(25, 10), lastActivityAt: at(25, 10) }), ended("s2", "cancelled", at(26, 10)), ended("s3", "finished", at(27, 9)), ended("s4", "failed", at(25, 10))];
      const view = todaysSubsessions(list, now);
      expect(ids(view.shown)).toEqual(["s1", "s3"]);
      expect(ids(view.earlier)).toEqual(["s2", "s4"]);
      expect([...view.shown, ...view.earlier].map((t) => t.id).sort()).toEqual(ids(list));
    });

    it("counts a task by when it last did anything: one that ended yesterday and was written to today is today's", () => {
      expect(todaysSubsessions([ended("s1", "finished", at(26, 10), { lastActivityAt: at(27, 8) })], now).earlier).toHaveLength(0);
      // The end is the later of the two.
      expect(todaysSubsessions([ended("s1", "finished", at(27, 8), { lastActivityAt: at(26, 10) })], now).earlier).toHaveLength(0);
    });

    it("takes the day from the viewer's own midnight, and does not take an unreadable or a slightly ahead time for an old one", () => {
      expect(startOfLocalDay(now)).toBe(at(27, 0));
      // Just after midnight, what ended a minute before it is yesterday's.
      expect(todaysSubsessions([ended("s1", "finished", at(26, 23, 59))], at(27, 0, 1)).earlier).toHaveLength(1);
      expect(todaysSubsessions([ended("s1", "finished", at(26, 23, 59))], at(26, 23, 59)).earlier).toHaveLength(0);
      // The daemon's clock a little ahead of the browser's, across midnight.
      expect(todaysSubsessions([ended("s1", "finished", at(28, 0, 1))], at(27, 23, 59)).earlier).toHaveLength(0);
      expect(todaysSubsessions([ended("s1", "finished", Number.NaN)], now).earlier).toHaveLength(0);
    });

    it("sets its timer for the viewer's next midnight, and never for no time at all", () => {
      expect(msToNextLocalDay(at(27, 0), at(27, 23, 59))).toBe(60_000);
      expect(msToNextLocalDay(at(27, 0), at(27, 0))).toBe(at(28, 0) - at(27, 0));
      // The clock already past it (the day has not been moved on yet): soon, not at once in a loop.
      expect(msToNextLocalDay(at(27, 0), at(28, 0, 5))).toBe(250);
    });

    describe("the day moves on while the rail is open", () => {
      afterEach(() => { vi.useRealTimers(); });
      const watch = (start: number) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        const days: number[] = [];
        let onVisible = () => {};
        const page = { addEventListener: (_: string, fn: () => void) => { onVisible = fn; }, removeEventListener: () => { onVisible = () => {}; } } as unknown as Document;
        const stop = watchLocalDay((today) => { if (days.at(-1) !== today) days.push(today); }, page);
        return { days, stop, visible: () => onVisible() };
      };

      it("at the viewer's midnight, not up to a minute after it", () => {
        const w = watch(at(27, 23, 59, 30));
        expect(w.days).toEqual([at(27, 0)]);
        vi.advanceTimersByTime(29_000);
        expect(w.days).toEqual([at(27, 0)]);
        vi.advanceTimersByTime(1_000);
        expect(w.days).toEqual([at(27, 0), at(28, 0)]);
        // And again the night after.
        vi.advanceTimersByTime(24 * 60 * 60 * 1000);
        expect(w.days.at(-1)).toBe(at(29, 0));
        w.stop();
      });

      it("still at midnight after the clock was put back, or forward, in between", () => {
        const back = watch(at(27, 23, 0, 30));
        // An hour back: the timer set for midnight fires an hour early, finds the same day, and is set again.
        vi.setSystemTime(at(27, 22, 0, 30));
        vi.advanceTimersByTime(2 * 60 * 60 * 1000 - 31_000);
        expect(back.days).toEqual([at(27, 0)]);
        vi.advanceTimersByTime(1_000);
        expect(back.days).toEqual([at(27, 0), at(28, 0)]);
        back.stop();
        vi.useRealTimers();

        const forward = watch(at(27, 20, 0, 30));
        // Two hours forward: the next look (within the minute) sets the timer for the midnight that is now nearer.
        vi.setSystemTime(at(27, 22, 0, 30));
        vi.advanceTimersByTime(2 * 60 * 60 * 1000 - 31_000);
        expect(forward.days).toEqual([at(27, 0)]);
        vi.advanceTimersByTime(1_000);
        expect(forward.days).toEqual([at(27, 0), at(28, 0)]);
        forward.stop();
      });

      it("as soon as the page comes back into view, and not at all once stopped", () => {
        const w = watch(at(27, 12));
        // A laptop asleep overnight: the clock moved, no timer ran.
        vi.setSystemTime(at(28, 8));
        w.visible();
        expect(w.days).toEqual([at(27, 0), at(28, 0)]);
        w.stop();
        vi.advanceTimersByTime(48 * 60 * 60 * 1000);
        expect(w.days).toEqual([at(27, 0), at(28, 0)]);
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it("has nothing to offer when there is nothing earlier", () => {
      expect(todaysSubsessions([], now)).toEqual({ shown: [], earlier: [] });
    });
  });
});

describe("a task's context window in its header", () => {
  it("writes token counts as k and M", () => {
    expect([0, 950, 1_499, 42_000, 222_400, 368_000, 999_499, 999_500, 1_000_000, 1_240_000].map(tokenCount))
      .toEqual(["0", "950", "1k", "42k", "222k", "368k", "999k", "1M", "1M", "1.2M"]);
  });

  it("reads as used / window, or the used count alone when the window is not known", () => {
    expect(contextReading({ used: 222_000, max: 1_000_000 })).toEqual({ text: "222k / 1M", used: 222_000, max: 1_000_000 });
    expect(contextReading({ used: 150_000, max: 200_000 })!.text).toBe("150k / 200k");
    expect(contextReading({ used: 222_000 })).toEqual({ text: "222k", used: 222_000 });
    expect(contextReading({ used: 222_000, max: 0 })).toEqual({ text: "222k", used: 222_000 });
    expect(contextReading(undefined)).toBeUndefined();
  });

  it("says a compaction's before → after, as a line of the task's updates", () => {
    expect(compactionSizes({ before: 222_000, after: 42_000 })).toBe("222k → 42k");
    expect(compactionSizes({ before: 222_000 })).toBe("222k");
    expect(compactionSizes({})).toBeUndefined();
    expect(compactionText({ before: 222_000, after: 42_000 })).toBe("Compacted: 222k → 42k");
    expect(compactionText({})).toBe("Compacted");
  });

  it("counts as high from four fifths of the window, and never without a window", () => {
    expect([[799_999, 1_000_000], [800_000, 1_000_000], [210_000, 200_000]].map(([used, max]) => contextIsHigh({ used, max }))).toEqual([false, true, true]);
    expect(contextIsHigh({ used: 900_000 })).toBe(false);
    expect(contextIsHigh(undefined)).toBe(false);
  });

  it("takes the reading from the detail once it is read: a task that left the list while open keeps no old one in view", () => {
    const kept = task({ context: { used: 368_000, max: 1_000_000 } });
    // Not read yet: the list's.
    expect(shownContext(undefined, kept)).toEqual({ used: 368_000, max: 1_000_000 });
    // Read after a compaction: the new reading, or none until its next turn; never the summary's old one.
    expect(shownContext(detail({ context: { used: 42_000, max: 1_000_000 } }), kept)).toEqual({ used: 42_000, max: 1_000_000 });
    expect(shownContext(detail(), kept)).toBeUndefined();
  });
});
