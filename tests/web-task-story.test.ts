import { describe, expect, it } from "vitest";
import type { WebSubsessionDetail } from "../src/web/protocol.js";
import { endsWithQuestion, needOf, ownerWroteLast, planOf, reportKey, reportsOf, storyLines, talkLines } from "../web/src/task-story.js";

const detail = (over: Partial<WebSubsessionDetail> = {}): WebSubsessionDetail => ({ id: "s1", title: "Album", status: "active", working: true, createdAt: 1, lastActivityAt: 1,
  activeMs: 0, revision: 1, writable: true, brief: "b", conversation: [], ...over });
const without = (value: WebSubsessionDetail, ...keys: (keyof WebSubsessionDetail)[]) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key as keyof WebSubsessionDetail))) as unknown as WebSubsessionDetail;
const said = (seq: number, from: "owner" | "task", text: string, kind?: "ask") => ({ seq, at: seq, from, kind: kind ?? (from === "owner" ? "message" as const : "reply" as const), text });
const step = (at: number, text: string, earlier?: true) => ({ at, text, ...(earlier ? { earlier } : {}) });
const talk = [said(1, "task", "Reproduced"), said(2, "owner", "Keep it small")];
const more = [...talk, said(3, "owner", "Rotation too")];
const answered = [...more, said(4, "task", "A second cause")];

const working = detail({ conversation: talk, doneSteps: [step(1, "Reproduce")], plan: [{ text: "Test", status: "in_progress" }, { text: "PR", status: "pending" }] });
const finished = detail({ status: "finished", working: false, conversation: talk, doneSteps: [step(1, "Reproduce"), step(2, "Test"), step(3, "PR")], report: "Fixed.", reportRound: 1, reportAfter: 2 });
const wrote = { ...finished, conversation: more };
const reopened = detail({ conversation: answered, report: "Fixed.", reportRound: 1, reportAfter: 2,
  doneSteps: [step(1, "Reproduce", true), step(2, "Test", true), step(3, "PR", true), step(5, "Reproduce rotation")], plan: [{ text: "Keep cells", status: "in_progress" }] });
const again = detail({ status: "finished", working: false, conversation: answered, pastReports: [{ round: 1, after: 2, text: "Fixed." }], report: "Rotation fixed.", reportRound: 2, reportAfter: 4,
  doneSteps: [step(1, "Reproduce", true), step(2, "Test", true), step(3, "PR", true), step(5, "Reproduce rotation"), step(6, "Keep cells")] });

describe("where each report was said", () => {
  it("is after the entry the server names, first when that is none", () => {
    expect(storyLines(again).map((line) => line.key)).toEqual(["e1", "e2", "r1", "e3", "e4", "r2"]);
    expect(storyLines({ ...finished, reportAfter: 0 }).map((line) => line.key)).toEqual(["r1", "e1", "e2"]);
  });
  it("is right before the next report when the server does not say, or last; its time is not used", () => {
    expect(storyLines({ ...again, pastReports: [{ round: 1, at: 1, text: "Fixed." }] }).map((line) => line.key)).toEqual(["e1", "e2", "e3", "e4", "r1", "r2"]);
    const unplaced = without({ ...wrote, reportAt: 2 }, "reportAfter");
    expect(storyLines(unplaced).map((line) => line.key)).toEqual(["e1", "e2", "e3", "r1"]);
  });
  it("falls back on the earlier reports an older server sends", () => {
    expect(storyLines(detail({ conversation: talk, report: "Second.", earlierReports: [{ seq: 1, text: "First." }] })).map((line) => line.key)).toEqual(["e1", "e2", "r1", "r:Second."]);
  });
});

describe("the conversation", () => {
  const marks = (value: WebSubsessionDetail) => talkLines(value).map((line) => line.kind === "entry" ? line.key : `${line.marker.kind}:${line.key}`);
  it("has every entry, and one marker where each report was made: no report's text, no plan", () => {
    expect(marks(again)).toEqual(["e1", "e2", "report:r1", "e3", "e4", "report:r2"]);
    expect(marks(working)).toEqual(["e1", "e2"]);
    const report = talkLines(again).flatMap((line) => line.kind === "marker" && line.marker.kind === "report" ? [line.marker.report] : []);
    expect(report.map((each) => [each.round, each.text])).toEqual([[1, "Fixed."], [2, "Rotation fixed."]]);
  });
  it("marks where the plan changed and where the task was reopened, by their time: before the first thing said after", () => {
    const value = { ...again, updates: [{ at: 3.5, kind: "update" as const, text: "Rotation is its own step", plan: true as const }, { at: 3.2, kind: "milestone" as const, milestone: "reopened" as const },
      { at: 2.5, kind: "update" as const, text: "A decision, not a plan change" }, { at: 0.5, kind: "milestone" as const, milestone: "started" as const }, { at: 9, kind: "update" as const, text: "Last", plan: true as const }] };
    expect(marks(value)).toEqual(["e1", "e2", "report:r1", "e3", "reopened:reopened3.2", "plan:plan3.5", "e4", "report:r2", "plan:plan9"]);
    const plan = talkLines(value).find((line) => line.key === "plan3.5");
    expect(plan).toMatchObject({ marker: { kind: "plan", at: 3.5, reason: "Rotation is its own step" } });
  });
  it("keeps a key for each line across readings, two markers of one moment included", () => {
    const twice = { ...working, updates: [{ at: 5, kind: "update" as const, text: "One", plan: true as const }, { at: 5, kind: "update" as const, text: "Two", plan: true as const }] };
    expect(marks(twice)).toEqual(["e1", "e2", "plan:plan5", "plan:plan5.1"]);
    expect(marks({ ...twice, conversation: more })).toEqual(["e1", "e2", "e3", "plan:plan5", "plan:plan5.1"]);
  });
  it("a report whose place is not known (an older record) has its line first: nothing said reads as said before it, and the owner still wrote last", () => {
    const unplaced = without(wrote, "reportAfter");
    expect(talkLines(unplaced).map((line) => line.key)).toEqual(["r1", "e1", "e2", "e3"]);
    expect(ownerWroteLast(unplaced)).toBe(true);
    // Those before it with no place either lead with it, in their order; one with a place keeps it.
    expect(talkLines(without({ ...again, pastReports: [{ round: 1, text: "Fixed." }] }, "reportAfter")).map((line) => line.key)).toEqual(["r1", "r2", "e1", "e2", "e3", "e4"]);
    expect(talkLines({ ...again, pastReports: [{ round: 1, text: "Fixed." }] }).map((line) => line.key)).toEqual(["e1", "e2", "e3", "e4", "r1", "r2"]);
  });
  it("says whether it ends on a question the owner is waited on for, and whether the owner wrote last", () => {
    const asking = detail({ status: "waiting", waitingOn: "owner", working: false, conversation: [...talk, said(3, "task", "Which one?", "ask")] });
    expect(endsWithQuestion(asking)).toBe(true);
    expect(endsWithQuestion({ ...asking, waitingOn: "external" })).toBe(false);
    expect(endsWithQuestion(working)).toBe(false);
    expect(ownerWroteLast(wrote)).toBe(true);
    expect(ownerWroteLast(again)).toBe(false);
    // A report made after their words answers them.
    expect(ownerWroteLast({ ...wrote, reportAfter: 3 })).toBe(false);
    expect(ownerWroteLast(detail())).toBe(false);
  });
});

describe("what the task is now", () => {
  const none = { done: [], left: [] };
  it("at work: the plan of the round under way, the earlier rounds' steps apart from it", () => {
    expect(planOf(working)).toEqual({ live: true, done: [step(1, "Reproduce")], doneCount: 1, ahead: [{ text: "Test", status: "in_progress" }, { text: "PR", status: "pending" }], left: [], earlier: none });
    const before = [step(1, "Reproduce", true), step(2, "Test", true), step(3, "PR", true)];
    expect(planOf(reopened)).toEqual({ live: true, done: [step(5, "Reproduce rotation")], doneCount: 1, ahead: [{ text: "Keep cells", status: "in_progress" }], left: [], earlier: { done: before, left: [] } });
    // A step a round left undone is behind it, not ahead.
    const left = planOf({ ...reopened, plan: [{ text: "Old", status: "left" as const }, { text: "Keep cells", status: "in_progress" as const }] })!;
    expect(left.ahead).toEqual([{ text: "Keep cells", status: "in_progress" }]);
    expect(left.earlier).toEqual({ done: before, left: ["Old"] });
  });
  it("counts every step done, also those the server no longer lists", () => {
    const long = { ...working, doneSteps: Array.from({ length: 20 }, (_, i) => step(i + 8, `Step ${i + 8}`)), progress: { done: 27, total: 29 } };
    expect(planOf(long)).toMatchObject({ doneCount: 27, done: { length: 20 } });
    // Ended, the server sends no count: a full list may not be all of them, one with an earlier round's step in it is.
    const ended = { ...without(long, "progress", "plan"), status: "finished" as const, doneSteps: long.doneSteps };
    expect(planOf(ended)!.doneCount).toBeUndefined();
    expect(planOf({ ...ended, doneSteps: [step(7, "Before", true), ...ended.doneSteps.slice(1)] })!.doneCount).toBe(19);
  });
  it("ended, or back at work with no new plan: nothing is under way, and every step is behind it, those not ticked as left", () => {
    expect(planOf(detail())).toBeUndefined();
    expect(planOf(finished)).toEqual({ live: false, done: finished.doneSteps, doneCount: 3, ahead: [], left: [], earlier: none });
    expect(planOf({ ...finished, status: "cancelled", plan: [{ text: "PR", status: "pending" }] })).toMatchObject({ live: false, ahead: [], left: ["PR"] });
    expect(planOf({ ...reopened, plan: [{ text: "Old", status: "left" }], doneSteps: [step(1, "Reproduce", true)] })).toEqual({ live: false, done: [], doneCount: 0, ahead: [], left: [], earlier: { done: [step(1, "Reproduce", true)], left: ["Old"] } });
  });
  it("has its reports newest first", () => {
    expect(reportsOf(again).map((report) => [reportKey(report), report.text])).toEqual([["r2", "Rotation fixed."], ["r1", "Fixed."]]);
    expect(reportsOf(working)).toEqual([]);
  });
  it("needs of its owner: a question without a word in it is a question too", () => {
    const asked = (text: string) => ({ ...detail(), status: "waiting" as const, waitingOn: "owner" as const, conversation: [{ seq: 1, at: 1, from: "task" as const, kind: "ask" as const, text }] });
    expect(needOf(asked("??"), undefined)).toEqual({ kind: "question", text: "??" });
    expect(needOf(asked("---\n??"), undefined)).toEqual({ kind: "question", text: "---" });
    // Nothing at all to show of it: whoever draws it says that the task waits.
    expect(needOf(asked(" "), undefined)).toEqual({ kind: "question", text: "" });
    expect(needOf(detail(), undefined, { id: 1, sessionId: "s", question: "??", options: [{ label: "A" }, { label: "B" }], state: "open" })).toEqual({ kind: "choice", text: "??" });
  });
  it("needs of its owner, in one line: the question it waits on them for, else what its report asks; nothing for a step or a report that asks nothing", () => {
    const asks = { ...working, status: "waiting" as const, waitingOn: "owner" as const, conversation: [...talk, said(3, "task", "## A or B?\n\nA is smaller.", "ask")] };
    expect(needOf(asks, undefined)).toEqual({ kind: "question", text: "A or B?" });
    expect(needOf({ ...asks, conversation: [...talk, said(3, "task", "---\n**#12: merge it?**", "ask")] }, undefined)).toEqual({ kind: "question", text: "#12: merge it?" });
    // Waiting on its owner with no question said: the header says why it waits.
    expect(needOf({ ...asks, conversation: talk }, undefined)).toBeUndefined();
    // With options it is answered on the first part, and picked it asks nothing more.
    const choice = { id: 1, sessionId: "s", question: "A or B?", options: [{ label: "A" }, { label: "B" }], state: "open" as const };
    expect(needOf(asks, undefined, choice)).toEqual({ kind: "choice", text: "A or B?" });
    expect(needOf(asks, undefined, { ...choice, state: "picked", picked: [0] })).toBeUndefined();
    expect(needOf(again, "Merge #3")).toEqual({ kind: "ask", text: "Merge #3" });
    expect(needOf(working, undefined)).toBeUndefined();
    expect(needOf(again, undefined)).toBeUndefined();
  });
});
