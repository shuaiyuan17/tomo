import { describe, expect, it } from "vitest";
import { TaskRuntimes } from "../src/agent/subsessions/task-runtime.js";
import type { TurnInFlight } from "../src/agent/subsessions/turn-plan.js";

const turn = { serial: 1, through: 0 } as TurnInFlight;

describe("TaskRuntimes", () => {
  it("makes a task's state on the first write, and reading makes none", () => {
    const runtimes = new TaskRuntimes();
    expect(runtimes.peek("s1")).toBeUndefined();
    expect([runtimes.driving.has("s1"), runtimes.inflight.has("s1"), runtimes.inflight.get("s1"), runtimes.tally.get("s1"), runtimes.unsavedSeen.get("s1")])
      .toEqual([false, false, undefined, undefined, undefined]);
    expect(runtimes.peek("s1")).toBeUndefined();
    expect(runtimes.of("s1")).toEqual({ driving: false, continueOwed: false, lastTurnFailed: false });
    expect(runtimes.of("s1")).toBe(runtimes.of("s1"));
  });

  it("shows the collaborators what the service wrote, task by task", () => {
    const runtimes = new TaskRuntimes();
    Object.assign(runtimes.of("s1"), { driving: true, inflight: turn, unsavedSeen: 4 });
    runtimes.of("s2").continueOwed = true;
    expect([runtimes.driving.has("s1"), runtimes.driving.has("s2")]).toEqual([true, false]);
    expect([runtimes.inflight.get("s1"), runtimes.inflight.has("s2")]).toEqual([turn, false]);
    expect(runtimes.unsavedSeen.get("s1")).toBe(4);
    expect(runtimes.turns()).toEqual([turn]);
  });

  it("settling a continue says whether one was owed, and makes no state for a task that has none", () => {
    const runtimes = new TaskRuntimes();
    runtimes.of("s1").continueOwed = true;
    expect([runtimes.continueOwed.delete("s1"), runtimes.continueOwed.delete("s1"), runtimes.continueOwed.delete("s9")]).toEqual([true, false, false]);
    expect(runtimes.peek("s9")).toBeUndefined();
  });

  it("names what is still held for a turn or a retry, and stops every retry at shutdown", () => {
    const runtimes = new TaskRuntimes();
    let fired = 0;
    Object.assign(runtimes.of("s1"), { driving: true, inflight: turn });
    runtimes.of("s2").settleTimer = setTimeout(() => { fired++; }, 0);
    runtimes.of("s3").lastTurnFailed = true;
    expect(runtimes.busy()).toEqual(["s1.driving", "s1.inflight", "s2.settleTimer"]);
    runtimes.clearSettleTimers();
    expect(runtimes.busy()).toEqual(["s1.driving", "s1.inflight"]);
    return new Promise<void>((resolve) => setTimeout(() => { expect(fired).toBe(0); resolve(); }, 5));
  });

  it("drops a task's entry once it holds nothing, and keeps it while anything is left", () => {
    const runtimes = new TaskRuntimes();
    Object.assign(runtimes.of("s1"), { driving: true, inflight: turn, continueOwed: true, unsavedSeen: 2, answerLost: ["hi"] });
    runtimes.clear("s1", "inflight");
    runtimes.clear("s1", "driving");
    runtimes.clear("s1", "unsavedSeen");
    runtimes.clear("s1", "answerLost");
    expect(runtimes.peek("s1")).toEqual({ driving: false, continueOwed: true, lastTurnFailed: false });
    expect(runtimes.continueOwed.delete("s1")).toBe(true);
    expect(runtimes.peek("s1")).toBeUndefined();

    runtimes.of("s2").settleTimer = setTimeout(() => undefined, 60_000);
    runtimes.of("s3").lastTurnFailed = true;
    runtimes.clearSettleTimers();
    expect(runtimes.peek("s2")).toBeUndefined();
    expect(runtimes.peek("s3")).toEqual({ driving: false, continueOwed: false, lastTurnFailed: true });
    runtimes.clear("s3", "lastTurnFailed");
    runtimes.clear("s9", "tally");
    expect([runtimes.peek("s3"), runtimes.peek("s9")]).toEqual([undefined, undefined]);
  });
});
