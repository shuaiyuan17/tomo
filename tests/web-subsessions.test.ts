import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SUBSESSION_EVENT_MS, WebChannel, type WebSubsessionAccess } from "../src/channels/web.js";
import { WatchBus } from "../src/watch/bus.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { CHECKPOINT_MAX, CONVERSATION_KEEP, PAST_REPORTS_KEEP, PAST_REPORT_MAX, TRANSITION_LOG_KEEP, UPDATES_KEEP, type SubsessionRecord } from "../src/agent/subsessions/types.js";
import { answersOwner } from "../src/agent/subsessions/record-helpers.js";
import type { OwnerConfig } from "../src/owner.js";
import { rpcSchema, type WebEvent, type WebSubsession } from "../src/web/protocol.js";
import { clipSearchQuery, MAX_BUFFER_BYTES, SEARCH_QUERY_MAX } from "../src/web/protocol.js";
import { BRIEF_LIMIT, EARLIER_REPORTS_LIMIT, ENTRY_LIMIT, MAX_RAIL_SUBSESSIONS, MAX_SEARCH_SUBSESSIONS, SEARCH_ANSWER_MAX_CHARS, SUBSESSION_ENDED_VISIBLE_MS, UPDATES_LIMIT, subsessionDetail, subsessionUpdates, subsessionList, subsessionSearch, subsessionView, runningSubsessions } from "../src/web/subsessions-view.js";

const NOW = 1_800_000_000_000;
const H = 3_600_000;
function record(id: string, extra: Partial<SubsessionRecord> = {}): SubsessionRecord {
  return {
    id, sessionKey: `task:${id}`, parentKey: "dm:owner", title: `Task ${id}`, brief: "Do the thing.", status: "active",
    createdAt: NOW - 2 * H, lastActivityAt: NOW - 60_000, activeMs: 1000, resumeNeeded: false, startDelivered: true,
    interruptStreak: 0, failStreak: 0, turnsWithoutProgress: 0, restartRequested: false, reportDelivered: false,
    compactPending: false, postCompactReminder: false, pendingInput: [], nextInputSeq: 1, ownerMessageIds: [],
    conversation: [], conversationSeq: 0, mirrorSeenSeq: 0, seenThrough: 0, sent: [], transitions: [], ...extra,
  };
}

describe("the rail's view of sub-sessions", () => {
  it("shows only the owner's scope, never another session's tasks or archived ones", () => {
    const tasks = [record("s1"), record("s2", { parentKey: "telegram:-100" }), record("s3", { status: "archived", endedAt: NOW - H })];
    expect(subsessionList(tasks, "dm:owner", NOW, () => false).map((t) => t.id)).toEqual(["s1"]);
    expect(subsessionView(tasks[1], "dm:owner", NOW, false)).toBeUndefined();
    expect(subsessionDetail(tasks[1], "dm:owner", NOW, false)).toBeUndefined();
    expect(subsessionDetail(tasks[2], "dm:owner", NOW, false)).toBeUndefined();
  });

  it("shows the owner every group's tasks, each named by its group, and a group only its own", () => {
    const tasks = [
      record("s1"),
      record("s2", { parentKey: "telegram:-100", title: "Club's" }),
      record("s3", { parentKey: "telegram:-200", title: "Team's" }),
      // A legacy raw DM key: neither the owner's nor a group's.
      record("s4", { parentKey: "telegram:777", title: "Someone's" }),
      record("s5", { parentKey: "telegram:-100", status: "archived", endedAt: NOW - H }),
    ];
    const names: Record<string, string> = { "telegram:-100": "  Book club  " };
    const owner = { scope: "dm:owner", groups: (key: string) => ({ sessionId: `id-${key}`, ...(names[key] ? { title: names[key] } : {}) }) };
    const list = subsessionList(tasks, owner, NOW, () => false);
    expect(list.map((t) => [t.id, t.group])).toEqual([
      ["s1", undefined], ["s2", { sessionId: "id-telegram:-100", title: "Book club" }], ["s3", { sessionId: "id-telegram:-200" }],
    ]);
    expect(subsessionDetail(tasks[1], owner, NOW, false)).toMatchObject({ id: "s2", group: { title: "Book club" } });
    // The home shows the owner's own work only.
    expect(runningSubsessions(list).map((t) => t.id)).toEqual(["s1"]);
    expect(subsessionView(tasks[3], owner, NOW, false)).toBeUndefined();
    expect(subsessionSearch(tasks, owner, NOW, "book club", () => false).map((t) => t.id)).toEqual(["s2"]);
    expect(subsessionSearch(tasks, owner, NOW, "someone", () => false)).toEqual([]);
    // A group it names no one for is not shown.
    expect(subsessionList(tasks, { scope: "dm:owner", groups: (key) => (key === "telegram:-200" ? { sessionId: "x" } : undefined) }, NOW, () => false).map((t) => t.id)).toEqual(["s1", "s3"]);
    // A group's own view: its tasks only, never the owner's or another group's, and never named as a group's.
    for (const scope of ["telegram:-100", { scope: "telegram:-100" }]) {
      expect(subsessionList(tasks, scope, NOW, () => false).map((t) => [t.id, t.group])).toEqual([["s2", undefined]]);
      expect(subsessionSearch(tasks, scope, NOW, "task", () => false).map((t) => t.id)).toEqual([]);
      expect(subsessionSearch(tasks, scope, NOW, "s", () => false).map((t) => t.id)).toEqual(["s2"]);
      expect(subsessionDetail(tasks[0], scope, NOW, false)).toBeUndefined();
      expect(subsessionDetail(tasks[2], scope, NOW, false)).toBeUndefined();
    }
  });

  it("keeps the owner's own recently ended tasks however many of the groups' ended too: each is capped on its own", () => {
    const ended = (id: string, i: number, extra: Partial<SubsessionRecord> = {}) => record(id, { status: "finished", endedAt: NOW - H - i, lastActivityAt: NOW - H - i, ...extra });
    // The groups' ended more recently than all of the owner's.
    const groups = Array.from({ length: MAX_RAIL_SUBSESSIONS + 5 }, (_, i) => ended(`s${100 + i}`, -1000 + i, { parentKey: "telegram:-100" }));
    const mine = Array.from({ length: MAX_RAIL_SUBSESSIONS }, (_, i) => ended(`s${i + 1}`, i));
    const owner = { scope: "dm:owner", groups: () => ({ sessionId: "g" }) };
    const list = subsessionList([...groups, ...mine], owner, NOW, () => false);
    expect(list.filter((t) => !t.group).map((t) => t.id)).toEqual(mine.map((r) => r.id));
    expect(list.filter((t) => t.group)).toHaveLength(MAX_RAIL_SUBSESSIONS);
    // The owner's own come first.
    expect(list.slice(0, MAX_RAIL_SUBSESSIONS).every((t) => !t.group)).toBe(true);
  });

  it("searches every task the owner may see, however old, by id, title, status, brief, step and ask", () => {
    const old = NOW - SUBSESSION_ENDED_VISIBLE_MS - 30 * 24 * H;
    const tasks = [
      record("s104", { title: "Fix the flaky signals test", brief: "The retry loop in ci.yml", status: "active", lastActivityAt: NOW - H }),
      record("s98", { title: "整理会议纪要", status: "finished", endedAt: old, lastActivityAt: old, ownerAction: "Merge PR #755", reportSeq: 2 }),
      record("s7", { title: "Flaky upload", status: "failed", endedAt: old - H, lastActivityAt: old - H }),
      record("s8", { title: "Flaky, another scope", parentKey: "telegram:-100" }),
      record("s9", { title: "Flaky, archived", status: "archived", endedAt: old }),
    ];
    const ids = (query: string) => subsessionSearch(tasks, "dm:owner", NOW, query, () => false).map((t) => t.id);
    // Old ended tasks the rail no longer lists are found; another scope's and archived ones never.
    expect(subsessionList(tasks, "dm:owner", NOW, () => false).map((t) => t.id)).toEqual(["s104", "s98"]);
    expect(ids("flaky")).toEqual(["s104", "s7"]);
    expect(ids("FLAKY signals")).toEqual(["s104"]);
    expect(ids("flaky 会议")).toEqual([]);
    expect(ids("104")).toEqual(["s104"]);
    expect(ids("s98")).toEqual(["s98"]);
    expect(ids("failed")).toEqual(["s7"]);
    expect(ids("ci.yml")).toEqual(["s104"]);
    expect(ids("#755")).toEqual(["s98"]);
    expect(ids("   ")).toEqual([]);
    const many = Array.from({ length: MAX_SEARCH_SUBSESSIONS + 9 }, (_, i) => record(`s${i + 200}`, { title: "bulk", status: "finished", endedAt: old - i, lastActivityAt: old - i }));
    const found = subsessionSearch(many, "dm:owner", NOW, "bulk", () => false);
    expect(found).toHaveLength(MAX_SEARCH_SUBSESSIONS);
    expect(found[0].id).toBe("s200");
    // The answer stays inside its share of the IPC budget whatever the rows carry (a model name is not clipped).
    const heavy = subsessionSearch(many, "dm:owner", NOW, "bulk", () => false, () => ({ model: "m".repeat(42_000) }));
    expect(heavy.length).toBeGreaterThan(0);
    expect(heavy.length).toBeLessThan(MAX_SEARCH_SUBSESSIONS);
    expect(JSON.stringify(heavy).length).toBeLessThanOrEqual(SEARCH_ANSWER_MAX_CHARS + heavy.length + 1);
    // Any case: a Greek title's final sigma is found by a plain one.
    expect(subsessionSearch([record("s1", { title: "ΟΔΟΣ" })], "dm:owner", NOW, "οδοσ", () => false)).toHaveLength(1);
    // A long query is cut at a whole character: half an emoji would match other emoji.
    const long = `${"a".repeat(SEARCH_QUERY_MAX - 1)}😀`;
    expect(clipSearchQuery(long)).toBe("a".repeat(SEARCH_QUERY_MAX - 1));
    expect(clipSearchQuery("flaky 😀")).toBe("flaky 😀");
  });

  it("keeps a finished task that needs the owner with the open ones, however long ago it finished", () => {
    const old = NOW - SUBSESSION_ENDED_VISIBLE_MS - H;
    const tasks = [
      record("s1", { status: "finished", endedAt: old, createdAt: NOW - 9 * H, ownerAction: "Merge PR #3", reportSeq: 2 }),
      record("s2", { status: "finished", endedAt: old }),
      record("s3", { status: "queued" }),
      // Set but no longer finished (reopened): not the owner's.
      record("s4", { status: "active", ownerAction: "stale", createdAt: NOW - H }),
    ];
    const list = subsessionList(tasks, "dm:owner", NOW, () => false);
    expect(list.map((t) => t.id)).toEqual(["s1", "s3", "s4"]);
    // With the report the ask belongs to, which the Done button answers.
    expect(list[0]).toMatchObject({ status: "finished", ownerAction: "Merge PR #3", reportSeq: 2 });
    expect(list[2]).not.toHaveProperty("ownerAction");
    expect(list[2]).not.toHaveProperty("reportSeq");
  });

  it("lists open tasks oldest first, then recently ended ones newest first, and drops old ended ones", () => {
    const tasks = [
      record("s1", { status: "finished", endedAt: NOW - 2 * H }),
      record("s2", { status: "waiting", waitingOn: "owner", createdAt: NOW - H }),
      record("s3", { status: "queued", createdAt: NOW - 3 * H }),
      record("s4", { status: "cancelled", endedAt: NOW - H }),
      record("s5", { status: "failed", endedAt: NOW - SUBSESSION_ENDED_VISIBLE_MS - 1 }),
    ];
    expect(subsessionList(tasks, "dm:owner", NOW, () => false).map((t) => t.id)).toEqual(["s3", "s2", "s4", "s1"]);
    const many = Array.from({ length: MAX_RAIL_SUBSESSIONS + 5 }, (_, i) => record(`s${i + 1}`, { createdAt: NOW - i }));
    // Every open task is listed however many there are; ended ones only fill what is left.
    expect(subsessionList(many, "dm:owner", NOW, () => false)).toHaveLength(MAX_RAIL_SUBSESSIONS + 5);
    const ended = Array.from({ length: MAX_RAIL_SUBSESSIONS }, (_, i) => record(`e${i}`, { status: "finished", endedAt: NOW - i - 1 }));
    expect(subsessionList([record("s1"), record("s2"), ...ended], "dm:owner", NOW, () => false).map((t) => t.id).slice(0, 3)).toEqual(["s1", "s2", "e0"]);
    expect(subsessionList([record("s1"), record("s2"), ...ended], "dm:owner", NOW, () => false)).toHaveLength(MAX_RAIL_SUBSESSIONS);
  });

  it("marks writable exactly the statuses the owner may still write to, and working only while open", () => {
    const view = (status: SubsessionRecord["status"], working = true) => subsessionView(record("s1", { status, ...(status === "waiting" ? { waitingOn: "external" as const } : {}) }), "dm:owner", NOW, working)!;
    expect(["queued", "active", "waiting", "finished"].map((s) => view(s as SubsessionRecord["status"]).writable)).toEqual([true, true, true, true]);
    expect(view("cancelled").writable).toBe(false);
    expect(view("failed").writable).toBe(false);
    expect(view("active").working).toBe(true);
    expect(view("finished").working).toBe(false);
    expect(view("waiting")).toMatchObject({ status: "waiting", waitingOn: "external" });
  });

  it("marks a task waiting on something external as working in the background only while its background work runs", () => {
    const waiting = record("s1", { status: "waiting", waitingOn: "external" });
    expect(subsessionView(waiting, "dm:owner", NOW, false, { background: true })).toMatchObject({ status: "waiting", waitingOn: "external", background: true });
    expect(subsessionView(waiting, "dm:owner", NOW, false, {})).not.toHaveProperty("background");
    // Never for a task waiting on the owner, nor one that is not waiting.
    expect(subsessionView(record("s2", { status: "waiting", waitingOn: "owner" }), "dm:owner", NOW, false, { background: true })).not.toHaveProperty("background");
    expect(subsessionView(record("s3", { status: "active" }), "dm:owner", NOW, false, { background: true })).not.toHaveProperty("background");
    const list = subsessionList([waiting, record("s4", { status: "waiting", waitingOn: "external", createdAt: NOW + 1 })], "dm:owner", NOW, () => false, (r) => ({ background: r.id === "s1" }));
    expect(list.map((v) => [v.id, v.background ?? false])).toEqual([["s1", true], ["s4", false]]);
    expect(subsessionDetail(waiting, "dm:owner", NOW, false, { background: true })?.background).toBe(true);
    expect(subsessionView(waiting, "dm:owner", NOW, false, { model: "claude-sonnet-5-5[1m]" })?.model).toBe("claude-sonnet-5-5[1m]");
    expect(subsessionView(waiting, "dm:owner", NOW, false)).not.toHaveProperty("model");
  });

  it("carries the conversation, brief and report, clipped to fit the IPC frame", () => {
    const detail = subsessionDetail(record("s1", {
      brief: "b".repeat(BRIEF_LIMIT + 10), quote: ["what the owner said"], report: "Done.", conversationSeq: 2,
      conversation: [{ seq: 1, at: NOW, from: "owner", kind: "message", text: "hi", files: 2 }, { seq: 2, at: NOW, from: "task", kind: "ask", text: "x".repeat(ENTRY_LIMIT + 5) }],
    }), "dm:owner", NOW, false)!;
    expect(detail.briefTruncated).toBe(true);
    expect(Array.from(detail.brief)).toHaveLength(BRIEF_LIMIT + 1);
    expect(detail.quote).toEqual(["what the owner said"]);
    expect(detail.report).toBe("Done.");
    expect(detail.revision).toBe(2);
    expect(detail.conversation[0]).toEqual({ seq: 1, at: NOW, from: "owner", kind: "message", text: "hi", files: 2 });
    expect(Array.from(detail.conversation[1].text)).toHaveLength(ENTRY_LIMIT + 1);
  });

  it("carries the checkpoint and the newest earlier reports, so the owner can read them", () => {
    const earlierReports = [{ seq: 1, text: "first" }, { seq: 2, text: "second" }, { seq: 3, text: "r".repeat(BRIEF_LIMIT + 3) }];
    const detail = subsessionDetail(record("s1", { checkpoint: "Pushed branch x; ruled out y.", earlierReports, report: "fourth", reportSeq: 4 }), "dm:owner", NOW, false)!;
    expect(detail.checkpoint).toBe("Pushed branch x; ruled out y.");
    expect(detail.earlierReports).toHaveLength(EARLIER_REPORTS_LIMIT);
    expect(detail.earlierReports![0]).toEqual({ seq: 2, text: "second" });
    expect(detail.earlierReports![1]).toMatchObject({ seq: 3, truncated: true });
    const bare = subsessionDetail(record("s1", { checkpoint: "  " }), "dm:owner", NOW, false)!;
    expect(bare).not.toHaveProperty("checkpoint");
    expect(bare).not.toHaveProperty("earlierReports");
  });

  it("carries the replaced reports with their round and time, and the latest one's", () => {
    const pastReports = [{ seq: 1, text: "first" }, { seq: 2, at: NOW - H, text: "second", cut: true as const }];
    const detail = subsessionDetail(record("s1", { status: "finished", endedAt: NOW, report: "third", reportSeq: 3, reportAt: NOW, pastReports }), "dm:owner", NOW, false)!;
    expect(detail.pastReports).toEqual([{ round: 1, text: "first" }, { round: 2, at: NOW - H, text: "second", truncated: true }]);
    expect(detail).toMatchObject({ reportRound: 3, reportAt: NOW });
    // An older record: the finish in its log says when.
    const older = record("s1", { report: "only", transitions: [null, { at: NOW - 5, from: "active", to: "finished", event: "finish" }] as unknown as SubsessionRecord["transitions"] });
    expect(subsessionDetail(older, "dm:owner", NOW, false)).toMatchObject({ reportRound: 1, reportAt: NOW - 5 });
    const bare = subsessionDetail(record("s1"), "dm:owner", NOW, false)!;
    for (const key of ["pastReports", "reportRound", "reportAt", "reportAfter"]) expect(bare).not.toHaveProperty(key);
    // The list's rows never carry a report.
    expect(subsessionView(older, "dm:owner", NOW, false)).not.toHaveProperty("reportAt");
  });

  it("says which conversation entry each report comes after, and every replaced report is in one list", () => {
    const say = (seq: number, at: number) => ({ seq, at, from: "task" as const, kind: "reply" as const, text: `e${seq}` });
    const base = { conversation: [say(4, NOW - 9), say(5, NOW - 3)], conversationSeq: 5, report: "third", reportSeq: 3, reportAt: NOW - 6 };
    const detail = subsessionDetail(record("s1", { ...base, reportAfter: 5, earlierReports: [{ seq: 1, text: "first" }, { seq: 2, text: "second" }],
      pastReports: [{ seq: 2, at: NOW - H, after: 3, text: "second" }] }), "dm:owner", NOW, false)!;
    expect(detail.reportAfter).toBe(5);
    // The first was replaced before Tomo kept them all: where it goes is not said.
    expect(detail.pastReports).toEqual([{ round: 1, text: "first" }, { round: 2, at: NOW - H, after: 3, text: "second" }]);
    // Five an older Tomo kept: all in the new list, the newest two in the old field.
    const five = subsessionDetail(record("s1", { ...base, reportSeq: 8, earlierReports: [2, 3, 4, 5, 6, 7].map((seq) => ({ seq, text: `r${seq}` })) }), "dm:owner", NOW, false)!;
    expect(five.pastReports!.map((p) => p.round)).toEqual([3, 4, 5, 6, 7]);
    expect(five.earlierReports!.map((e) => e.seq)).toEqual([6, 7]);
    // An older record: placed by its time.
    expect(subsessionDetail(record("s1", base), "dm:owner", NOW, false)!.reportAfter).toBe(4);
    expect(subsessionDetail(record("s1", { ...base, reportAt: NOW - 20 }), "dm:owner", NOW, false)!.reportAfter).toBe(0);
  });

  it("marks the steps done before the task was last reopened, the ones progress does not count", () => {
    const doneSteps = [{ at: 30, text: "a" }, { at: 10, text: "b" }, { at: 20, text: "c" }];
    const marks = (over: Partial<SubsessionRecord>) => subsessionDetail(record("s1", { doneSteps, ...over }), "dm:owner", NOW, false)!.doneSteps!.map((d) => d.earlier);
    expect(marks({ stepsDone: 1 })).toEqual([true, true, undefined]);
    expect(marks({ stepsDone: 0 })).toEqual([true, true, true]);
    // More counted than are kept, or never counted: none is known to be earlier.
    expect(marks({ stepsDone: 40 })).toEqual([undefined, undefined, undefined]);
    expect(marks({})).toEqual([undefined, undefined, undefined]);
  });

  it("a detail at every limit stays under the shared IPC budget", () => {
    // A control character is six bytes in JSON: the worst there is.
    const full = (n: number) => "\u0001".repeat(n);
    const detail = subsessionDetail(record("s1", {
      brief: full(BRIEF_LIMIT), checkpoint: `x${full(CHECKPOINT_MAX - 1)}`, report: full(20_000), reportSeq: 9,
      conversation: Array.from({ length: CONVERSATION_KEEP }, (_, i) => ({ seq: i + 1, at: NOW, from: "task" as const, kind: "reply" as const, text: full(ENTRY_LIMIT) })),
      earlierReports: [7, 8].map((seq) => ({ seq, text: full(BRIEF_LIMIT) })), quote: Array.from({ length: 10 }, () => full(2_000)),
      pastReports: Array.from({ length: PAST_REPORTS_KEEP }, (_, i) => ({ seq: 4 + i, at: NOW, text: full(PAST_REPORT_MAX) })),
    }), "dm:owner", NOW, false)!;
    expect(detail.pastReports).toHaveLength(PAST_REPORTS_KEEP);
    expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(MAX_BUFFER_BYTES);
  });

  it("says a finished task is answering only when it is told so", () => {
    const view = (status: SubsessionRecord["status"], answering: boolean) => subsessionView(record("s1", { status }), "dm:owner", NOW, true, { answering })!;
    expect(view("finished", true)).toMatchObject({ status: "finished", working: false, answering: true });
    expect(view("finished", false)).not.toHaveProperty("answering");
    expect(view("active", true)).not.toHaveProperty("answering");
  });

  it("says a command waits for memory only of a task at work", () => {
    const view = (status: SubsessionRecord["status"]) => subsessionView(record("s1", { status }), "dm:owner", NOW, true, { waitingForMemory: true })!;
    expect(view("active")).toMatchObject({ working: true, waitingForMemory: true });
    expect(view("finished")).not.toHaveProperty("waitingForMemory");
  });

  it("a word is being answered from when a turn has it, and only the owner's after the report", () => {
    const input = (seq: number, from: "owner" | "main" = "owner") => ({ seq, text: "and this?", from, ...(from === "owner" ? { checked: true as const } : {}) });
    const answers = (extra: Partial<SubsessionRecord>, through = 4) => answersOwner(record("s1", { status: "finished", reportThrough: 3, ...extra }), through);
    expect(answers({ pendingInput: [input(4)] })).toBe(true);
    // The turn does not have it yet; the message the report answered; one held; the main session's note.
    expect(answers({ pendingInput: [input(4)] }, 3)).toBe(false);
    expect(answers({ pendingInput: [] })).toBe(false);
    expect(answers({ pendingInput: [input(3)] })).toBe(false);
    expect(answers({ pendingInput: [input(4)], heldThrough: 4 })).toBe(false);
    expect(answers({ pendingInput: [input(4, "main")] })).toBe(false);
    expect(answers({ status: "active", pendingInput: [input(4)] })).toBe(false);
  });

  it("a group's past reports and answering reach only a client that asked for the groups' tasks", () => {
    const task = record("s2", { parentKey: "telegram:-100", status: "finished", endedAt: NOW, report: "second", reportSeq: 2, reportAt: NOW,
      pastReports: [{ seq: 1, at: NOW - H, text: "first" }], pendingInput: [{ seq: 1, text: "hi", from: "owner", checked: true }] });
    const asked = { scope: "dm:owner", groups: () => ({ sessionId: "g" }) };
    expect(subsessionDetail(task, asked, NOW, true, { answering: true })).toMatchObject({ group: { sessionId: "g" }, answering: true, pastReports: [{ round: 1 }] });
    for (const viewer of ["dm:owner", { scope: "dm:owner" }, "telegram:-200", { scope: "dm:owner", groups: () => undefined }]) {
      expect(subsessionDetail(task, viewer, NOW, true)).toBeUndefined();
      expect(subsessionList([task], viewer, NOW, () => true)).toEqual([]);
      expect(subsessionSearch([task], viewer, NOW, "first", () => true)).toEqual([]);
    }
  });
});

describe("a sub-session's plan, done steps and updates", () => {
  const transitions: SubsessionRecord["transitions"] = [
    { at: NOW - 50, from: null, to: "queued", event: "spawn" },
    { at: NOW - 40, from: "queued", to: "active", event: "start" },
    { at: NOW - 30, from: "active", to: "waiting", event: "wait_external" },
    { at: NOW - 25, from: "waiting", to: "queued", event: "cron_wake" },
    { at: NOW - 24, from: "queued", to: "active", event: "start" },
    { at: NOW - 10, from: "active", to: "waiting", event: "ask" },
    { at: NOW - 5, from: "waiting", to: "active", event: "owner_message" },
    { at: NOW, from: "active", to: "finished", event: "finish" },
  ];

  it("lists the task's updates and its milestones, newest first, without the queued/active churn", () => {
    const r = record("s1", { transitions, updates: [{ at: NOW - 35, text: "Chose approach B" }, { at: NOW - 15, kind: "plan", text: "Dropped step C" }, { at: NOW, text: "Shipped" }] });
    expect(subsessionUpdates(r)).toEqual([
      // At the same instant the milestone reads as the later of the two.
      { at: NOW, kind: "milestone", milestone: "finished" },
      { at: NOW, kind: "update", text: "Shipped" },
      { at: NOW - 10, kind: "milestone", milestone: "waitingOwner" },
      { at: NOW - 15, kind: "update", text: "Dropped step C", plan: true },
      { at: NOW - 35, kind: "update", text: "Chose approach B" },
      { at: NOW - 40, kind: "milestone", milestone: "started" },
    ]);
    // Once the spawn has left the capped log, no start reads as the first one.
    expect(subsessionUpdates(record("s1", { transitions: transitions.slice(1) })).some((e) => e.kind === "milestone" && e.milestone === "started")).toBe(false);
    expect(subsessionUpdates(record("s1", { transitions: [{ at: NOW, from: "active", to: "failed", event: "fail" }] }))).toEqual([{ at: NOW, kind: "milestone", milestone: "failed" }]);
    // A cancel says why when the reason was the canceller's own words; the harness's fixed (English) reasons and other milestones carry none.
    expect(subsessionUpdates(record("s1", { transitions: [{ at: NOW, from: "active", to: "cancelled", event: "cancel", reason: "not needed\nany more", said: true }] })))
      .toEqual([{ at: NOW, kind: "milestone", milestone: "cancelled", reason: "not needed any more" }]);
    expect(subsessionUpdates(record("s1", { transitions: [{ at: NOW, from: "active", to: "cancelled", event: "cancel", reason: "stopped by the owner (/s stop)" }] })))
      .toEqual([{ at: NOW, kind: "milestone", milestone: "cancelled" }]);
    expect(subsessionUpdates(record("s1", { transitions: [{ at: NOW, from: "active", to: "failed", event: "fail", reason: "interrupted by 4 restarts in a row" }] })))
      .toEqual([{ at: NOW, kind: "milestone", milestone: "failed" }]);
    expect(subsessionUpdates(record("s1", { transitions: [{ at: NOW, from: "active", to: "waiting", event: "ask", reason: "a question" }] })))
      .toEqual([{ at: NOW, kind: "milestone", milestone: "waitingOwner" }]);
  });

  it("skips a transition entry that is not shaped like one, instead of failing the detail", () => {
    const log = [null, { at: "x", from: "active", to: "finished", event: "finish" }, { at: NOW, from: "active", to: "failed", event: "fail" }] as unknown as SubsessionRecord["transitions"];
    expect(subsessionUpdates(record("s1", { transitions: log }))).toEqual([{ at: NOW, kind: "milestone", milestone: "failed" }]);
  });

  it("drops a time no Date can hold (1e20) instead of breaking the task view", () => {
    const far = 1e20;
    const detail = subsessionDetail(record("s1", {
      transitions: [{ at: far, from: "active", to: "failed", event: "fail" }],
      updates: [{ at: far, text: "far" }, { at: NOW, text: "ok" }],
      doneSteps: [{ at: far, text: "far step" }, { at: NOW, text: "step" }],
    }), "dm:owner", NOW, false)!;
    expect(detail.updates?.map((e) => (e.kind === "update" ? e.text : e.milestone))).toEqual(["ok"]);
    expect(detail.doneSteps?.map((d) => d.text)).toEqual(["step"]);
    for (const at of [...(detail.updates ?? []), ...(detail.doneSteps ?? [])].map((e) => e.at)) expect(() => new Date(at).toISOString()).not.toThrow();
  });

  it("does not repeat 'waiting for you' for a second ask while still waiting, but does after an answer", () => {
    const asks = (log: SubsessionRecord["transitions"]) => subsessionUpdates(record("s1", { transitions: log })).filter((e) => e.kind === "milestone" && e.milestone === "waitingOwner").length;
    expect(asks([
      { at: NOW - 3, from: "active", to: "waiting", event: "ask" },
      { at: NOW - 2, from: "waiting", to: "waiting", event: "ask" },
    ])).toBe(1);
    expect(asks([
      { at: NOW - 3, from: "active", to: "waiting", event: "ask" },
      { at: NOW - 2, from: "waiting", to: "active", event: "owner_message" },
      { at: NOW - 1, from: "active", to: "waiting", event: "ask" },
    ])).toBe(2);
  });

  it("shows the plan step in progress as what an open task is doing now", () => {
    const plan = [{ text: "Write tests", status: "in_progress" as const }, { text: "Open the PR", status: "pending" as const }];
    expect(subsessionView(record("s1", { plan }), "dm:owner", NOW, false)?.step).toBe("Write tests");
    expect(subsessionView(record("s1", { plan: [{ text: "Later", status: "pending" }] }), "dm:owner", NOW, false)).not.toHaveProperty("step");
    // Progress: steps done since it was last reopened, of those and the ones ahead; none without a plan or once ended.
    const doneSteps = [{ at: NOW - 90, text: "Old" }, { at: NOW - 20, text: "New" }];
    const steps = [{ text: "Now", status: "in_progress" as const }, { text: "Later", status: "pending" as const }];
    const progress = (over: Parameters<typeof record>[1]) => subsessionView(record("s1", over), "dm:owner", NOW, false)?.progress;
    expect(progress({ plan: steps, doneSteps })).toEqual({ done: 2, total: 4 });
    expect(progress({ plan: steps, doneSteps, stepsDone: 1 })).toEqual({ done: 1, total: 3 });
    expect(progress({ doneSteps })).toBeUndefined();
    expect(progress({ plan: steps, doneSteps, status: "finished" })).toBeUndefined();
    expect(subsessionView(record("s1", { plan, status: "finished", endedAt: NOW }), "dm:owner", NOW, false)).not.toHaveProperty("step");
  });

  it("caps the updates it sends, keeps done steps in order, and shows a finished task's plan as left", () => {
    // Every update the record keeps is shown, whatever its milestones.
    const updates = Array.from({ length: UPDATES_KEEP }, (_, i) => ({ at: NOW - 1000 + i, text: `u${i}` }));
    const milestones = Array.from({ length: TRANSITION_LOG_KEEP }, (_, i) => ({ at: NOW - 2000 + i, from: "active" as const, to: "finished" as const, event: "finish" }));
    const shown = subsessionUpdates(record("s1", { updates, transitions: milestones }));
    expect(shown.filter((u) => u.kind === "update")).toHaveLength(UPDATES_KEEP);
    expect(shown).toHaveLength(UPDATES_LIMIT);
    const many = Array.from({ length: TRANSITION_LOG_KEEP + 10 }, (_, i) => ({ at: NOW - 2000 + i, from: "active" as const, to: "finished" as const, event: "finish" }));
    expect(subsessionUpdates(record("s1", { updates, transitions: many }))).toHaveLength(UPDATES_LIMIT);
    const plan = [{ text: "Write tests", status: "in_progress" as const }, { text: "Open the PR", status: "pending" as const }];
    const doneSteps = [{ at: NOW - 20, text: "Read the code", result: "found it" }, { at: NOW - 10, text: "Fix it" }];
    const open = subsessionDetail(record("s1", { plan, doneSteps }), "dm:owner", NOW, false)!;
    expect(open.plan).toEqual(plan);
    expect(open.doneSteps).toEqual(doneSteps);
    const ended = subsessionDetail(record("s1", { plan, doneSteps, status: "finished", endedAt: NOW }), "dm:owner", NOW, false)!;
    expect(ended.plan).toEqual([{ text: "Write tests", status: "left" }, { text: "Open the PR", status: "left" }]);
    expect(subsessionDetail(record("s1", { plan, status: "cancelled", endedAt: NOW }), "dm:owner", NOW, false)).not.toHaveProperty("plan");
    expect(ended.doneSteps).toEqual(doneSteps);
    // Nothing to show, nothing sent; and the list rows never carry any of it.
    const bare = subsessionDetail(record("s1"), "dm:owner", NOW, false)!;
    for (const key of ["plan", "doneSteps", "updates"]) expect(bare).not.toHaveProperty(key);
    const row = subsessionView(record("s1", { plan, doneSteps, updates }), "dm:owner", NOW, false)!;
    for (const key of ["plan", "doneSteps", "updates"]) expect(row).not.toHaveProperty(key);
  });
});

describe("the task table tells its listener about every write", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  it("calls onChange after a write, and a throwing listener does not fail the write", () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-web-sub-"));
    const onChange = vi.fn(() => { throw new Error("listener broke"); });
    const store = new SubsessionStore(join(dir, "t.json"), { onChange });
    const created = store.create({ parentKey: "dm:owner", title: "T", brief: "b" });
    expect(onChange).toHaveBeenCalledTimes(1);
    store.update(created.id, (r) => { r.plan = [{ text: "halfway", status: "in_progress" }]; });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(store.get(created.id)?.plan?.[0].text).toBe("halfway");
    store.list();
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

const owner: OwnerConfig = { name: "owner", telegram: ["test-owner"], imessage: [] };
const channels: WebChannel[] = [];
afterEach(async () => { vi.useRealTimers(); for (const channel of channels.splice(0)) await channel.stop(); });
const summary = (id: string): WebSubsession => ({ id, title: "T", status: "waiting", waitingOn: "owner", working: false, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 3, writable: true });
function setup(access?: Partial<WebSubsessionAccess>, configured: OwnerConfig | null = owner) {
  const bus = new WatchBus();
  const full: WebSubsessionAccess | undefined = access ? {
    list: () => ({ available: true, tasks: [summary("s1")] }), get: () => undefined,
    message: () => ({ ok: true, duplicate: false, task: summary("s1") }), done: () => ({ ok: true, task: summary("s1") }), answer: () => ({ ok: false, reason: "no_question" }), ...access } : undefined;
  const channel = new WebChannel(configured ?? undefined, bus, { ...(full ? { subsessions: full } : {}) });
  channels.push(channel);
  const handler = vi.fn(async () => true);
  channel.onMessage(handler);
  const events: WebEvent[] = [];
  channel.events.subscribe(({ event }) => events.push(event));
  return { channel, bus, events, handler };
}

describe("WebChannel: the owner's sub-sessions", () => {
  it("writes to a task through the access only, never through the DM's message handler", () => {
    const message = vi.fn(() => ({ ok: true as const, duplicate: false, task: summary("s1") }));
    const { channel, handler } = setup({ message });
    const requestId = randomUUID();
    expect(channel.messageSubsession("s1", { requestId, text: "use plan B" })).toEqual({ status: "delivered", task: summary("s1") });
    expect(message).toHaveBeenCalledWith("s1", "use plan B", requestId, {});
    expect(handler).not.toHaveBeenCalled();
  });

  it("names each refusal, and refuses with no owner or with sub-sessions off", () => {
    const codes: Array<[string, number, string]> = [["unknown", 404, "subsession_not_found"], ["ended", 409, "subsession_ended"], ["full", 429, "subsession_inbox_full"], ["unreadable", 503, "subsessions_unavailable"], ["secret", 422, "subsession_secret"], ["unchecked", 503, "subsessions_unavailable"]];
    for (const [reason, status, code] of codes) {
      const { channel } = setup({ message: () => ({ ok: false, reason: reason as "unknown" }) });
      expect(() => channel.messageSubsession("s1", { requestId: randomUUID(), text: "x" })).toThrow(expect.objectContaining({ status, code }));
    }
    expect(() => setup().channel.messageSubsession("s1", { requestId: randomUUID(), text: "x" })).toThrow(expect.objectContaining({ status: 503, code: "subsessions_unavailable" }));
    expect(() => setup({}, null).channel.messageSubsession("s1", { requestId: randomUUID(), text: "x" })).toThrow(expect.objectContaining({ status: 409, code: "owner_setup_required" }));
    expect(setup().channel.subsessionList()).toEqual({ available: false, tasks: [] });
    expect(() => setup({ get: () => undefined }).channel.subsession("s9")).toThrow(expect.objectContaining({ status: 404, code: "subsession_not_found" }));
    // A table that cannot be read right now is not "gone": the chat reads again.
    expect(() => setup({ get: () => null }).channel.subsession("s1")).toThrow(expect.objectContaining({ status: 503, code: "subsessions_unavailable" }));
  });

  it("Done goes through the access with the report the page showed, and names each refusal", () => {
    const done = vi.fn(() => ({ ok: true as const, task: summary("s1") }));
    const { channel, handler } = setup({ done });
    expect(channel.markSubsessionDone("s1", { report: 2 })).toEqual({ task: summary("s1") });
    expect(done).toHaveBeenCalledWith("s1", 2, {});
    expect(handler).not.toHaveBeenCalled();
    const codes: Array<[string, number, string]> = [["unknown", 404, "subsession_not_found"], ["nothing", 409, "subsession_nothing_to_do"], ["newer", 409, "subsession_newer_report"], ["unreadable", 503, "subsessions_unavailable"]];
    for (const [reason, status, code] of codes) {
      const { channel: refusing } = setup({ done: () => ({ ok: false, reason: reason as "unknown" }) });
      expect(() => refusing.markSubsessionDone("s1", { report: 1 })).toThrow(expect.objectContaining({ status, code }));
    }
    expect(() => setup().channel.markSubsessionDone("s1", { report: 1 })).toThrow(expect.objectContaining({ status: 503, code: "subsessions_unavailable" }));
    expect(() => setup({}, null).channel.markSubsessionDone("s1", { report: 1 })).toThrow(expect.objectContaining({ status: 409, code: "owner_setup_required" }));
  });

  it("tells the browser of a burst of table changes once", async () => {
    vi.useFakeTimers();
    const { channel, events } = setup({});
    channel.publishSubsessionsChanged(); channel.publishSubsessionsChanged(); channel.publishSubsessionsChanged();
    expect(events.filter((e) => e.type === "subsessions")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(SUBSESSION_EVENT_MS);
    expect(events.filter((e) => e.type === "subsessions")).toHaveLength(1);
  });

  it("a task's turn starting or ending updates the rail, and nothing else about it reaches the browser", async () => {
    vi.useFakeTimers();
    const { bus, events } = setup({});
    bus.publish({ type: "turn.start", sessionKey: "task:s1", source: "background" } as never);
    bus.publish({ type: "transcript", sessionKey: "task:s1" } as never);
    bus.publish({ type: "tool.start", sessionKey: "task:s1", tool: "Bash" } as never);
    await vi.advanceTimersByTimeAsync(SUBSESSION_EVENT_MS);
    expect(events.map((e) => e.type)).toEqual(["subsessions"]);
  });
});

describe("the RPC surface for sub-sessions", () => {
  it("accepts only sub-session ids and a non-empty message", () => {
    const epoch = randomUUID();
    const ok = (input: unknown) => rpcSchema.safeParse(input).success;
    expect(ok({ method: "subsession", id: "s12" })).toBe(true);
    for (const id of ["s0", "dm:owner", "task:s1", "S1", "s1/../x", "telegram:-100"]) expect(ok({ method: "subsession", id })).toBe(false);
    expect(ok({ method: "subsession-message", epoch, id: "s1", input: { requestId: randomUUID(), text: "hi" } })).toBe(true);
    expect(ok({ method: "subsession-message", epoch, id: "s1", input: { requestId: randomUUID(), text: "   " } })).toBe(false);
    expect(ok({ method: "subsession-message", epoch, id: "s1", input: { requestId: randomUUID(), text: "hi", targetId: "x" } })).toBe(false);
    // Done names a report: a whole number from 1, nothing else.
    expect(ok({ method: "subsession-done", epoch, id: "s1", input: { report: 1 } })).toBe(true);
    for (const report of [0, -1, 1.5, "1", undefined]) expect(ok({ method: "subsession-done", epoch, id: "s1", input: { report } })).toBe(false);
    expect(ok({ method: "subsession-done", epoch, id: "s1", input: { report: 1, extra: true } })).toBe(false);
    expect(ok({ method: "subsession-done", id: "s1", input: { report: 1 } })).toBe(false);
    expect(ok({ method: "subsession-done", epoch, id: "task:s1", input: { report: 1 } })).toBe(false);
  });
});
