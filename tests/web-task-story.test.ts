import { describe, expect, it } from "vitest";
import type { WebSubsessionDetail } from "../src/web/protocol.js";
import { otherSteps, readStory, storyLines, type TaskStory } from "../web/src/task-story.js";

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
const keys = (story: TaskStory) => story.items.map((item) => item.key + (item.kind === "report" && item.folded ? " folded" : ""));
const before = (story: TaskStory) => story.before.map((line) => line.key);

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

describe("a task's page as it is opened", () => {
  it("at work: from the owner's last message on, the plan last", () => {
    const story = readStory(undefined, working);
    expect(before(story)).toEqual(["e1"]);
    expect(keys(story)).toEqual(["e2", "plan1"]);
  });
  it("finished: its report, then what was said since; the steps are folded away", () => {
    const story = readStory(undefined, wrote);
    expect(before(story)).toEqual(["e1", "e2"]);
    expect(keys(story)).toEqual(["r1", "e3"]);
    expect(otherSteps(story, wrote).done.map((s) => s.text)).toEqual(["Reproduce", "Test", "PR"]);
  });
  it("at work again: the last report is one line, then the owner's words, the answer and this round's plan", () => {
    const story = readStory(undefined, reopened);
    expect(before(story)).toEqual(["e1", "e2"]);
    expect(keys(story)).toEqual(["r1 folded", "e3", "e4", "plan1"]);
    expect(otherSteps(story, reopened).done.map((s) => s.text)).toEqual(["Reproduce", "Test", "PR"]);
  });
  it("finished again: the earlier report is folded away with the rest", () => {
    const story = readStory(undefined, again);
    expect(before(story)).toEqual(["e1", "e2", "r1", "e3", "e4"]);
    expect(keys(story)).toEqual(["r2"]);
  });
  it("finished, its report's place unknown: the report leads and nothing said is hidden", () => {
    const unplaced = without(wrote, "reportAfter");
    const story = readStory(undefined, unplaced);
    expect(before(story)).toEqual([]);
    expect(keys(story)).toEqual(["r1", "e1", "e2", "e3"]);
  });
  it("asking the owner: the question is last, under the plan", () => {
    const asks = { ...working, status: "waiting" as const, waitingOn: "owner" as const, conversation: [...talk, said(3, "task", "A or B?", "ask")] };
    expect(keys(readStory(undefined, asks))).toEqual(["e2", "plan1", "e3"]);
  });
  it("with nothing said and no plan, it is bare, and stays marked so", () => {
    const story = readStory(undefined, detail());
    expect(story.bare).toBe(true);
    expect(readStory(story, working).bare).toBe(true);
    expect(readStory(undefined, working).bare).toBe(false);
  });
});

describe("a page kept open", () => {
  it("only gains at its end: report, the owner's words, the answer, a new round, a second report", () => {
    let story = readStory(undefined, working);
    const steps: [WebSubsessionDetail, string[]][] = [
      [finished, ["e2", "plan1", "r1"]], [wrote, ["e2", "plan1", "r1", "e3"]], [reopened, ["e2", "plan1", "r1", "e3", "e4", "plan2"]], [again, ["e2", "plan1", "r1", "e3", "e4", "plan2", "r2"]]];
    for (const [read, shown] of steps) {
      story = readStory(story, read);
      expect(keys(story)).toEqual(shown);
      expect(before(story)).toEqual(["e1"]);
    }
    expect(story.items.filter((item) => item.kind === "plan").map((plan) => [plan.live, plan.done.map((s) => s.text)])).toEqual([[false, ["Reproduce", "Test", "PR"]], [false, ["Reproduce rotation", "Keep cells"]]]);
    expect(otherSteps(story, again).done).toEqual([]);
  });
  it("a round missed between two readings is still another plan", () => {
    const next = { ...reopened, reportRound: 2, pastReports: [{ round: 1, after: 2, text: "Fixed." }], report: "Second.", reportAfter: 3 };
    const story = readStory(readStory(undefined, reopened), next);
    expect(story.items.filter((item) => item.kind === "plan").map((plan) => plan.live)).toEqual([false, true]);
  });
  it("what the report asks stays with it once it is no longer asked", () => {
    const asked = readStory(undefined, finished, { text: "Merge it", round: 1 });
    const story = readStory(asked, wrote);
    expect(story.items[0]).toMatchObject({ key: "r1", action: "Merge it" });
    expect(readStory(undefined, finished, { text: "Merge it", round: 2 }).items[0]).not.toHaveProperty("action");
  });
  it("a folded report stays folded, its number arriving late", () => {
    const older = without(reopened, "reportRound", "reportAfter");
    const opened = readStory(undefined, older);
    expect(keys(opened)[0]).toBe("r:Fixed. folded");
    const story = readStory(opened, { ...older, status: "finished", report: "Second.", earlierReports: [{ seq: 1, text: "Fixed." }] });
    expect(keys(story)[0]).toBe("r1 folded");
    expect(keys(story).filter((key) => key.startsWith("r"))).toEqual(["r1 folded", "r:Second."]);
  });
  it("what did not change is the same object, so its row is not drawn again", () => {
    const story = readStory(undefined, reopened);
    const next = readStory(story, structuredClone(reopened));
    expect(next.items.every((item, i) => item === story.items[i])).toBe(true);
  });
});
