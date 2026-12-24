import { describe, expect, it } from "vitest";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";
import { subsessionDetail, subsessionView } from "../src/web/subsessions-view.js";

// Every field a task's row and its opened detail can carry, written out key by
// key: the order is what the browser receives. What each means:
// tests/web-subsessions.test.ts.

const NOW = 1_800_000_000_000;
const H = 3_600_000;
function record(extra: Partial<SubsessionRecord> = {}): SubsessionRecord {
  return {
    id: "s1", sessionKey: "task:s1", parentKey: "dm:owner", title: "Task", brief: "Do the thing.", status: "active",
    createdAt: NOW - 2 * H, lastActivityAt: NOW - 60_000, activeMs: 1000, resumeNeeded: false, startDelivered: true,
    interruptStreak: 0, failStreak: 0, turnsWithoutProgress: 0, restartRequested: false, reportDelivered: false,
    compactPending: false, postCompactReminder: false, pendingInput: [], nextInputSeq: 1, ownerMessageIds: [],
    conversation: [], conversationSeq: 3, mirrorSeenSeq: 0, seenThrough: 0, sent: [], transitions: [], ...extra,
  };
}
const view = (r: SubsessionRecord, live = {}) => JSON.stringify(subsessionView(r, "dm:owner", NOW, true, live));
/** A long text as its first characters and its length in code points, so the snapshot stays small. */
const short = (_key: string, value: unknown) => (typeof value === "string" && value.length > 80 ? `${value.slice(0, 8)}…(${Array.from(value).length})` : value);
const detail = (r: SubsessionRecord, live = {}) => JSON.stringify(subsessionDetail(r, "dm:owner", NOW, true, live), short, 1);

describe("a task's row, field by field", () => {
  it("a cloud task without a budget, and one with both", () => {
    expect(view(record({ backend: "managed", remote: { spentCents: 250 } as SubsessionRecord["remote"] })))
      .toBe('{"id":"s1","title":"Task","status":"active","working":true,"backend":"managed","spentUsd":2.5,"createdAt":1799992800000,"lastActivityAt":1799999940000,"activeMs":1000,"revision":3,"writable":true}');
    expect(view(record({ backend: "managed", remote: { budgetCents: 1000 } as SubsessionRecord["remote"] })))
      .toBe('{"id":"s1","title":"Task","status":"active","working":true,"backend":"managed","budgetUsd":10,"createdAt":1799992800000,"lastActivityAt":1799999940000,"activeMs":1000,"revision":3,"writable":true}');
  });

  it("an agent task named by its live label, its record, or nothing", () => {
    expect(view(record({ backend: "acp" }))).toContain('"backend":"acp","agent":"agent"');
    expect(view(record({ backend: "acp", acp: { agent: "codex" } as SubsessionRecord["acp"] }))).toContain('"backend":"acp","agent":"codex"');
    expect(view(record({ backend: "acp", acp: { agent: "codex" } as SubsessionRecord["acp"] }), { agent: "x".repeat(50) })).toContain(`"agent":"${"x".repeat(40)}…"`);
  });

  it("live marks, an end, pull requests and the context, in order", () => {
    const pr = { url: "https://example.test/pr/1", title: "PR", state: "open" };
    expect(view(record({ status: "waiting", waitingOn: "external", endedAt: NOW - H, lastContextTokens: 1200.4, lastContextMax: 0 }), { background: true, answering: true, model: "m", pullRequests: [pr] }))
      .toBe('{"id":"s1","title":"Task","status":"waiting","waitingOn":"external","working":true,"background":true,"model":"m","createdAt":1799992800000,"lastActivityAt":1799999940000,"endedAt":1799996400000,"activeMs":1000,"revision":3,"writable":true,"context":{"used":1200},"pullRequests":[{"url":"https://example.test/pr/1","title":"PR","state":"open"}]}');
    expect(view(record({ status: "finished", endedAt: NOW - H }), { answering: true, background: true, pullRequests: [] }))
      .toBe('{"id":"s1","title":"Task","status":"finished","working":false,"answering":true,"createdAt":1799992800000,"lastActivityAt":1799999940000,"endedAt":1799996400000,"activeMs":1000,"revision":3,"writable":true}');
  });
});

describe("what came of a finished task, for its line in the chat", () => {
  const result = (report: string | undefined, status: SubsessionRecord["status"] = "finished") => subsessionView(record({ status, report }), "dm:owner", NOW, false)?.result;
  it("the first line of its report that says something, past a heading, clipped; none for one that is not finished", () => {
    expect(result("All three answered.\n\nMore below.")).toBe("All three answered.");
    expect(result("\n## Result\n\n---\n**Merged** the PR\n")).toBe("**Merged** the PR");
    expect(result("# Only a heading")).toBe("Only a heading");
    expect(result("x".repeat(300))).toBe(`${"x".repeat(200)}…`);
    expect(result("---")).toBeUndefined();
    expect(result(undefined)).toBeUndefined();
    expect(result("Partly done", "active")).toBeUndefined();
    expect(result("Partly done", "cancelled")).toBeUndefined();
  });
});

describe("a task's detail, field by field", () => {
  it("the waiting reason, a checkpoint, a plan, compactions and the report's round and place", () => {
    const r = record({
      status: "waiting", waitingOn: "owner", waitingReason: "Which one?", checkpoint: "  half done  ", quote: ["a quoted line"],
      plan: [{ text: "first", status: "in_progress" }, { text: "second", status: "pending" }],
      compactions: [{ at: NOW - H, by: "auto", ok: true, before: 5000 }, { at: NOW - H, by: "owner", ok: true, after: 1000.6 }, { at: NOW, by: "auto", ok: false }] as SubsessionRecord["compactions"],
      report: "r".repeat(20_001), reportDelivered: true,
      conversation: [{ seq: 1, at: NOW - H, from: "owner", kind: "message", text: "hi", files: 2 }],
    });
    expect(detail(r)).toMatchSnapshot();
  });

  it("a report with its time, placed in the conversation", () => {
    const r = record({ status: "finished", endedAt: NOW - H, report: "done", reportAt: NOW - H,
      conversation: [{ seq: 4, at: NOW - 2 * H, from: "task", kind: "notify", text: "on it" }, { seq: 5, at: NOW, from: "owner", kind: "message", text: "thanks" }] });
    expect(detail(r)).toContain('"report": "done",\n "reportRound": 1,\n "reportAt": 1799996400000,\n "reportAfter": 4\n}');
  });

  it("earlier and past reports, done steps across stretches", () => {
    const r = record({
      status: "finished", endedAt: NOW - H,
      doneSteps: [{ at: NOW - 3 * H, text: "old" }, { at: NOW - H, text: "new", result: "ok" }, { at: Number.NaN, text: "bad" }] as SubsessionRecord["doneSteps"], stepsDone: 1,
      earlierReports: [{ seq: 1, text: "one" }, { seq: 2, text: "e".repeat(9000) }, { seq: 3, text: "three" }, { seq: "x", text: 1 }] as unknown as SubsessionRecord["earlierReports"],
      pastReports: [{ seq: 3, text: "three kept", at: NOW - 2 * H, after: 4, cut: true }, { seq: 0, text: "zero" }] as SubsessionRecord["pastReports"],
    });
    expect(detail(r)).toMatchSnapshot();
  });
});
