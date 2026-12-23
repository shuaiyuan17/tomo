/**
 * The background-task state of a session (src/agent/background-tasks.ts): its
 * cases one by one, then random sequences of everything that can happen to it
 * (levels, ends, sightings of a report, the clock, the process going), with
 * what must hold checked after every step.
 *
 * Reproducible: the seed is fixed (FC_SEED overrides it, FC_RUNS the number of runs).
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BackgroundTasks, isTaskReportOrigin } from "../src/agent/background-tasks.js";
import type { TaskEndStatus } from "../src/watch/protocol.js";

const SEED = Number(process.env.FC_SEED ?? 20261223);
const RUNS = Number(process.env.FC_RUNS ?? 500);

const entries = (...ids: string[]) => ids.map((task_id) => ({ task_id }));

describe("BackgroundTasks", () => {
  it("is quiet until a task joins, running while one is live", () => {
    const tasks = new BackgroundTasks();
    expect([tasks.phase(), tasks.count(), tasks.anyLive()]).toEqual(["quiet", 0, false]);
    expect(tasks.level(entries("a", "b"))).toBe(false);
    expect([tasks.phase(), tasks.count(), tasks.anyLive()]).toEqual(["running", 2, true]);
  });

  it("counts an ambient task as live, and as nothing else", () => {
    const tasks = new BackgroundTasks();
    expect(tasks.level([{ task_id: "w", ambient: true }])).toBe(true);
    expect([tasks.phase(), tasks.count(), tasks.anyLive()]).toEqual(["quiet", 0, true]);
    tasks.level([]);
    expect([tasks.phase(), tasks.anyLive()]).toEqual(["quiet", false]);
  });

  it.each<[string, Array<[string, TaskEndStatus]>, string]>([
    ["with no end on record", [], "report-due"],
    ["completed", [["a", "completed"]], "report-due"],
    ["failed", [["a", "failed"]], "report-due"],
    ["stopped", [["a", "stopped"]], "quiet"],
  ])("the last task gone %s: %s", (_how, ended, phase) => {
    const tasks = new BackgroundTasks();
    tasks.level(entries("a"));
    expect(tasks.level([], new Map(ended))).toBe(true);
    expect(tasks.phase()).toBe(phase);
  });

  it("owes the report of a task that ended while another still ran, whatever became of the other", () => {
    const tasks = new BackgroundTasks();
    tasks.level(entries("a", "b"));
    tasks.level(entries("b"), new Map([["a", "completed"]]));
    expect(tasks.phase()).toBe("running");
    tasks.level([], new Map([["b", "stopped"]]));
    expect(tasks.phase()).toBe("report-due");
  });

  it("a report seen while a task still runs settles what was owed then", () => {
    const tasks = new BackgroundTasks();
    tasks.level(entries("a", "b"));
    tasks.level(entries("b"), new Map([["a", "completed"]]));
    tasks.reportSeen();
    tasks.level([], new Map([["b", "stopped"]]));
    expect(tasks.phase()).toBe("quiet");
  });

  it("a report is due only so long, counted from when the last task left", () => {
    let now = 1_000;
    const tasks = new BackgroundTasks(() => now);
    tasks.level(entries("a", "b"));
    tasks.level(entries("b"), new Map([["a", "completed"]]));
    now = 50_000;
    tasks.level([], new Map([["b", "completed"]]));
    now = 50_000 + 599;
    expect(tasks.reportDueWithin(600)).toBe(true);
    now = 50_000 + 600;
    expect(tasks.reportDueWithin(600)).toBe(false);
    expect(tasks.phase()).toBe("report-due");
  });

  it("a level that repeats an empty set does not start the wait again", () => {
    let now = 0;
    const tasks = new BackgroundTasks(() => now);
    tasks.level(entries("a"));
    tasks.level([]);
    now = 500;
    tasks.level([]);
    tasks.level([{ task_id: "w", ambient: true }]);
    expect(tasks.reportDueWithin(500)).toBe(false);
  });

  it("the process gone: nothing runs and nothing is owed", () => {
    const tasks = new BackgroundTasks();
    tasks.level([...entries("a"), { task_id: "w", ambient: true }]);
    tasks.level([{ task_id: "w", ambient: true }]);
    tasks.reset();
    expect([tasks.phase(), tasks.anyLive()]).toEqual(["quiet", false]);
  });

  it("tells a task's own notification from the other deliveries that share its kind", () => {
    expect(isTaskReportOrigin({ kind: "task-notification" })).toBe(true);
    expect(isTaskReportOrigin({ kind: "task-notification", subkind: "scheduled-trigger" })).toBe(false);
    expect(isTaskReportOrigin({ kind: "human" })).toBe(false);
    expect(isTaskReportOrigin(undefined)).toBe(false);
  });
});

type Op =
  | { op: "level"; background: string[]; ambient: string[]; ended: Array<[string, TaskEndStatus]> }
  | { op: "seen" }
  | { op: "tick"; ms: number }
  | { op: "reset" };

const IDS = ["a", "b", "c", "d"];
const statusArb = fc.constantFrom<TaskEndStatus>("completed", "failed", "stopped");
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    op: fc.constant("level" as const),
    background: fc.subarray(IDS),
    ambient: fc.subarray(IDS),
    ended: fc.array(fc.tuple(fc.constantFrom(...IDS), statusArb), { maxLength: 4 }),
  }) },
  { weight: 2, arbitrary: fc.constant<Op>({ op: "seen" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 2_000 }) }) },
  { weight: 1, arbitrary: fc.constant<Op>({ op: "reset" }) },
);

const MAX_AGE = 1_000;

describe("BackgroundTasks, any sequence of events", () => {
  it("keeps its invariants after every step", () => {
    fc.assert(fc.property(fc.array(opArb, { maxLength: 40 }), (ops) => {
      let now = 0;
      const tasks = new BackgroundTasks(() => now);
      // The reference: which tasks are live, and whether one that was not stopped has left since the last sighting.
      let live = new Set<string>();
      let watchers = new Set<string>();
      let owed = false;
      let emptiedAt: number | null = null;

      for (const op of ops) {
        if (op.op === "tick") now += op.ms;
        if (op.op === "seen") { tasks.reportSeen(); owed = false; }
        if (op.op === "reset") { tasks.reset(); live = new Set(); watchers = new Set(); owed = false; }
        if (op.op === "level") {
          // An id listed both ways is one task: ambient wins, as a filter on the flag would have it.
          const ambient = new Set(op.ambient);
          const background = new Set(op.background.filter((id) => !ambient.has(id)));
          const ended = new Map(op.ended);
          const left = [...live].filter((id) => !background.has(id) && !ambient.has(id));
          if (left.some((id) => ended.get(id) !== "stopped")) owed = true;
          const emptied = tasks.level([
            ...[...background].map((task_id) => ({ task_id })),
            ...[...ambient].map((task_id) => ({ task_id, ambient: true })),
          ], ended);
          if (live.size > 0 && background.size === 0 && owed) emptiedAt = now;
          live = background;
          watchers = ambient;
          expect(emptied).toBe(background.size === 0);
        }

        const phase = tasks.phase();
        expect(tasks.count()).toBe(live.size);
        expect(tasks.anyLive()).toBe(live.size > 0 || watchers.size > 0);
        expect(phase).toBe(live.size > 0 ? "running" : owed ? "report-due" : "quiet");
        // Never both: a report is waited for only when nothing runs.
        if (phase === "report-due") expect(tasks.count()).toBe(0);
        // The bounded reading never says more than the unbounded one, and gives up on time.
        const bounded = tasks.reportDueWithin(MAX_AGE);
        if (bounded) expect(phase).toBe("report-due");
        if (phase === "report-due") expect(bounded).toBe(now - (emptiedAt ?? 0) < MAX_AGE);
        if (op.op === "seen" || op.op === "reset") expect(phase === "report-due").toBe(false);
      }
    }), { seed: SEED, numRuns: RUNS });
  });

  it("stopping every task never leaves a report due that was not due before", () => {
    fc.assert(fc.property(fc.subarray(IDS, { minLength: 1 }), fc.boolean(), (ids, sawOne) => {
      const tasks = new BackgroundTasks();
      tasks.level(ids.map((task_id) => ({ task_id })));
      if (sawOne) tasks.reportSeen();
      tasks.level([], new Map(ids.map((id) => [id, "stopped" as const])));
      expect(tasks.phase()).toBe("quiet");
    }), { seed: SEED, numRuns: 100 });
  });
});
