// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebSubsession, WebSubsessionDetail } from "../src/web/protocol.js";

const read = vi.hoisted(() => ({ detail: undefined as unknown }));
vi.mock("../web/src/api.js", async (original) => ({ ...await original<typeof import("../web/src/api.js")>(), api: async () => read.detail }));

import { SubsessionView } from "../web/src/subsession-view.js";
import { Updates } from "../web/src/task-story-view.js";
import { i18n } from "../web/src/i18n/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s3", title: "Read a README", status: "active", working: true,
  model: "claude-opus-5-5", createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true, ...over });
const detailOf = (summary: WebSubsession, over: Partial<WebSubsessionDetail> = {}): WebSubsessionDetail => ({ ...summary, brief: "Read it and say what it is for.", conversation: [], ...over });
const header = (summary: WebSubsession) => renderToStaticMarkup(<SubsessionView summary={summary} revision={1} onBack={() => {}} done={async () => summary} />);

/** The words of the state line in a header's markup. */
const stateLine = (view: string) => { const page = new DOMParser().parseFromString(view, "text/html"); return page.querySelector("[data-testid=subsession-state]")!.textContent; };

let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
/** The view once it has read the task's detail. */
let opened = 0;
const open = async (summary: WebSubsession, over: Partial<WebSubsessionDetail> = {}) => {
  read.detail = detailOf(summary, over);
  await act(async () => { root.render(<SubsessionView key={++opened} summary={summary} revision={1} onBack={() => {}} done={async () => summary} send={async () => summary} />); });
  await act(async () => {});
};
const q = (testid: string) => host.querySelector<HTMLElement>(`[data-testid=${testid}]`);

const press = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
/** A tab is chosen as the pointer goes down on it. */
const choose = (tab: "status" | "talk") => act(async () => { q(`subsession-tab-${tab}`)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });

// How full an opened task's context window is: at the foot of what the task is now, and on its state line once it is filling up.
describe("a task's context usage in its opened view", () => {
  it("is at the foot of what the task is now, not on the state line; the model is in the header", async () => {
    await open(task({ context: { used: 222_000, max: 1_000_000 } }), { checkpoint: "Branch pushed", conversation: [{ seq: 1, at: 5, from: "owner", kind: "message", text: "Go on" }] });
    expect(q("subsession-context")).toBeNull();
    expect(q("subsession-status-scroll")!.querySelector("[data-status-parts]")!.lastElementChild).toBe(q("subsession-foot"));
    expect(q("subsession-foot")!.textContent).toBe("BriefContext: 222k / 1M");
    expect(q("subsession-model")!.textContent).toBe("Opus 5.5");
    expect(q("subsession-model")!.closest("[data-testid=subsession-status-scroll], [data-testid=subsession-scroll]")).toBeNull();
    // What a task noted for itself is not its reader's.
    expect(host.textContent).not.toContain("Branch pushed");
  });

  it("is said nowhere when the server sends no reading (an older one, a task that has not run)", async () => {
    await open(task());
    expect(host.textContent).not.toContain("Context:");
  });

  it("is on the state line, in the warn colour, from four fifths of the window", async () => {
    await open(task({ context: { used: 799_000, max: 1_000_000 } }));
    expect(q("subsession-context")).toBeNull();
    await open(task({ context: { used: 800_000, max: 1_000_000 } }));
    expect(q("subsession-context")!.textContent).toBe("Context: 800k / 1M");
    expect(q("subsession-context")!.className).toContain("text-warn");
    await i18n.changeLanguage("zh-Hans");
    expect(stateLine(header(task({ context: { used: 900_000, max: 1_000_000 } })))).toContain("上下文：900k / 1M");
  });
});

// Each compaction is a line of "Decisions and updates", where it happened among them.
describe("a task's compactions among its decisions and updates", () => {
  const texts = (html: string) => [...html.matchAll(/<li[^>]*data-kind="([a-z]+)"[^>]*>.*?<span class="min-w-[^"]*">(.*?)<\/span>/g)].map((m) => [m[1], m[2]]);
  it("stand in time order, newest first, each with its sizes", async () => {
    await act(async () => root.render(<Updates updates={[{ at: 30, kind: "update", text: "Chose B" }, { at: 10, kind: "update", text: "Read the code" }]}
      compactions={[{ at: 5, by: "auto", before: 368_000, after: 40_000 }, { at: 20, by: "main", before: 222_000 }, { at: 40, by: "limit" }]} />));
    expect(texts(host.innerHTML)).toHaveLength(3);
    await press(host.querySelector("button"));
    const html = host.innerHTML;
    expect(texts(html)).toEqual([["compaction", "Compacted"], ["update", "Chose B"], ["compaction", "Compacted: 222k"], ["update", "Read the code"], ["compaction", "Compacted: 368k → 40k"]]);
  });
  it("in the owner's language, and alone they still make the section", async () => {
    await i18n.changeLanguage("zh-Hans");
    expect(texts(renderToStaticMarkup(<Updates compactions={[{ at: 5, by: "auto", before: 222_000, after: 42_000 }]} />))).toEqual([["compaction", "压缩过：222k → 42k"]]);
    expect(renderToStaticMarkup(<Updates />)).toBe("");
  });
  it("an opened task with nothing else to show of its work shows them", async () => {
    await open(task(), { compactions: [{ at: 5, by: "auto", before: 222_000, after: 42_000 }] });
    expect(q("subsession-updates")!.textContent).toContain("Compacted: 222k → 42k");
    expect(q("subsession-compacted")).toBeNull();
  });
});

// What a task asks of the owner: a paragraph at the size of the text under the header, with Done right after it.
describe("what an opened task asks", () => {
  const needsYou = task({ status: "finished", working: false, ownerAction: "Review PR #3 and merge it", reportSeq: 2 });
  const shown = { report: "All done.", reportRound: 2, reportAfter: 0 };
  it("stands above the report, at text size, with Done in it", async () => {
    await open(needsYou, shown);
    const ask = q("subsession-ask")!;
    expect(ask.querySelector("p")!.textContent).toBe("Review PR #3 and merge it");
    expect(ask.querySelector("p")!.className).toContain("text-ui");
    expect(q("subsession-state")!.textContent).toMatch(/^Needs you/);
    // The report follows it, under its number.
    expect(ask.nextElementSibling).toBe(q("subsession-report"));
    expect(q("subsession-report")!.querySelector("section")!.getAttribute("aria-label")).toBe("Report 2");
    expect(ask.querySelector("[data-testid=subsession-done]")!.textContent).toBe("Done");
  });
  it("once done, it stays, greyed: its button can be neither seen nor pressed, and keeps its room", async () => {
    read.detail = detailOf(needsYou, shown);
    const done = vi.fn(async () => task({ status: "finished", working: false }));
    await act(async () => { root.render(<SubsessionView key="done" summary={needsYou} revision={1} onBack={() => {}} done={done} />); });
    await press(q("subsession-done"));
    expect(done).toHaveBeenCalledWith("s3", 2);
    const ask = q("subsession-ask")!;
    expect(ask.querySelector("p")!.className).toContain("text-muted-foreground");
    const button = ask.querySelector("[data-testid=subsession-done]")!.parentElement!;
    expect(button.className).toContain("invisible");
    expect(button.hasAttribute("inert")).toBe(true);
    expect(q("subsession-state")!.textContent).toMatch(/^Done/);
  });
  it("is shown without its report too, when the task could not be read or has none", async () => {
    await open(needsYou);
    expect(q("subsession-ask")!.textContent).toContain("Review PR #3 and merge it");
    expect(q("subsession-done")).not.toBeNull();
  });
  it("a task waiting on its question (no waitingOn) is plain waiting: no paragraph, no Done", async () => {
    await open(task({ status: "waiting", working: false }), { waitingReason: "asked the main session: Which of the two layouts?" });
    expect(q("subsession-ask")).toBeNull();
    expect(q("subsession-done")).toBeNull();
    expect(q("subsession-state")!.textContent).toMatch(/^Waiting · asked the main session/);
  });
  it("a paused task asked nothing: why it waits is the harness's wording, small on the state line, not a paragraph of the task's", async () => {
    const paused = task({ status: "waiting", waitingOn: "owner", working: false });
    await open(paused, { waitingReason: "the weekly quota window is at 92%" });
    expect(q("subsession-ask")).toBeNull();
    expect(q("subsession-state")!.textContent).toMatch(/^Waiting for you · the weekly quota window is at 92%/);
    expect(q("subsession-reason")!.closest("p")).toBe(q("subsession-state"));
  });
  it("no other task has the paragraph", async () => {
    await open(task({ status: "finished", working: false }), { report: "All done." });
    expect(q("subsession-ask")).toBeNull();
  });
});

// The page under its header, in two parts: what the task is now, and what was said.
describe("an opened task's page", () => {
  /** What the task is now, top to bottom. */
  const status = () => [...q("subsession-status-scroll")!.querySelector("[data-status-parts]")!.children].map((el) => el.getAttribute("data-testid"));
  /** What was said: who said each thing, and the markers among them. */
  const talk = () => [...host.querySelectorAll("[data-testid=subsession-scroll] > ol > li")].map((li) => li.getAttribute("data-testid") ?? li.firstElementChild?.getAttribute("data-from") ?? li.firstElementChild?.getAttribute("data-marker") ?? "nothing");
  const tab = () => host.querySelector("[role=tab][aria-selected=true]")!.firstChild!.textContent;
  const last = () => host.querySelector("[data-testid=subsession-scroll] > ol > li:last-child")!;
  const report = () => q("subsession-report")!;
  const foot = (label: RegExp) => [...q("subsession-foot")!.querySelectorAll("button")].find((el) => label.test(el.textContent ?? ""));
  const earlier = () => [...host.querySelectorAll<HTMLElement>("[data-testid=subsession-earlier-report]")];
  const said = [{ seq: 1, at: 5, from: "owner" as const, kind: "message" as const, text: "Go on" }];
  const done = task({ status: "finished", working: false });
  const first = { report: "All done.", reportRound: 1, reportAfter: 1, conversation: said };
  const write = async (text: string) => {
    const box = host.querySelector("textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  };

  it("of a finished task opens on what it is now: its report first, the steps behind it in one line, its foot; the conversation has a marker where the report was made, not its text", async () => {
    await open(done, { ...first, doneSteps: [{ at: 2, text: "Read the README", result: "It is a CLI" }] });
    expect(tab()).toBe("Now");
    expect(status()).toEqual(["subsession-report", "subsession-plan", "subsession-foot"]);
    expect(report().textContent).toContain("All done.");
    const steps = q("subsession-status")!.querySelector("[data-testid=subsession-plan]")!;
    expect(steps.textContent).toBe("1 step done");
    await press(steps.querySelector("button"));
    expect(steps.textContent).toContain("Read the README");
    // One report, on top: the foot has the brief alone.
    expect(q("subsession-brief")).toBeNull();
    expect(q("subsession-foot")!.querySelectorAll("button")).toHaveLength(1);
    await press(q("subsession-foot")!.querySelector("button"));
    expect(q("subsession-brief")!.textContent).toContain("Read it and say what it is for.");
    expect(talk()).toEqual(["owner", "report"]);
    expect(last().textContent).toContain("Report 1");
    expect(q("subsession-scroll")!.textContent).not.toContain("All done.");
    // Both parts are there, one of them shown.
    expect([q("subsession-status")!.className.includes("hidden"), q("subsession-talk")!.className.includes("hidden")]).toEqual([false, true]);
    await choose("talk");
    expect(tab()).toBe("Conversation");
    expect([q("subsession-status")!.className.includes("hidden"), q("subsession-talk")!.className.includes("hidden")]).toEqual([true, false]);
    // The marker leads to the report.
    await press(last().querySelector("button"));
    expect(tab()).toBe("Now");
  });
  it("of a working one that was talked to opens on the conversation, with one line over it that says the step it is on and opens the plan in place", async () => {
    await open(task(), { conversation: said, doneSteps: [{ at: 2, text: "Read the README" }], plan: [{ text: "Write it up", status: "in_progress" }, { text: "Send it", status: "pending" }] });
    expect(tab()).toBe("Conversation");
    expect(talk()).toEqual(["owner"]);
    const now = q("subsession-now")!;
    expect(now.dataset.now).toBe("step");
    expect(now.textContent).toBe("Step 2 of 3Write it up");
    // Closed until it is pressed; open, the plan is under the line and the conversation is not moved.
    expect(now.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
    expect(q("subsession-now-plan")).toBeNull();
    await press(now.querySelector("button"));
    expect(now.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(q("subsession-now-plan")!.className).toContain("absolute");
    expect(q("subsession-now-plan")!.textContent).toContain("Send it");
    expect(tab()).toBe("Conversation");
    // A press elsewhere, Escape, or a second press closes it.
    await act(async () => { host.querySelector("textarea")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(q("subsession-now-plan")).toBeNull();
    await press(now.querySelector("button"));
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(q("subsession-now-plan")).toBeNull();
    await press(now.querySelector("button"));
    await press(now.querySelector("button"));
    expect(q("subsession-now-plan")).toBeNull();
    // What it is now starts with the plan: the steps done in one line.
    expect(status()).toEqual(["subsession-plan", "subsession-foot"]);
    const plan = q("subsession-status")!.querySelector<HTMLElement>("[data-testid=subsession-plan]")!;
    expect(plan.textContent).toContain("1 step done");
    expect(plan.textContent).not.toContain("Read the README");
    expect(plan.textContent).toContain("1 of 3 steps done");
    await press(plan.querySelector("button"));
    expect(plan.textContent).toContain("Read the README");
  });
  it("the plan counts every step done, and says when it lists only the latest of them", async () => {
    await open(task({ progress: { done: 27, total: 28 } }), { doneSteps: [{ at: 1, text: "Read the README" }], plan: [{ text: "Send it", status: "in_progress" }] });
    const plan = q("subsession-status")!.querySelector<HTMLElement>("[data-testid=subsession-plan]")!;
    expect(plan.textContent).toContain("27 steps done");
    expect(plan.textContent).toContain("27/28");
    expect(plan.textContent).not.toContain("Latest");
    await press(plan.querySelector("button"));
    expect(plan.textContent).toContain("Latest 1 step");
  });
  it("the steps done are a line each, which opens to what came of it; one with nothing more to say does not open; earlier rounds' stand apart, in the same fold", async () => {
    await open(task({ progress: { done: 2, total: 3 } }), { doneSteps: [{ at: 1, text: "Read the README", earlier: true }, { at: 2, text: "Measure", result: "61 minutes" }, { at: 3, text: "Tidy" }], plan: [{ text: "Send it", status: "in_progress" }] });
    const plan = q("subsession-status")!.querySelector<HTMLElement>("[data-testid=subsession-plan]")!;
    const fold = plan.querySelector("button")!;
    expect(fold.textContent).toBe("2 steps done · earlier rounds");
    await press(fold);
    const round = (name: string) => plan.querySelector(`[data-round=${name}]`)!;
    expect(round("earlier").textContent).toBe("Earlier roundsDone: Read the README");
    expect(round("this").textContent).toBe("This roundDone: MeasureDone: Tidy");
    expect(plan.querySelectorAll("ol button")).toHaveLength(1);
    const step = round("this").querySelector("button")!;
    expect(step.getAttribute("aria-expanded")).toBe("false");
    await press(step);
    expect(round("this").querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(round("this").textContent).toContain("61 minutes");
  });
  it("with nothing said yet, opens on what it is now: its foot is all there is, and the conversation says it is empty", async () => {
    await open(task());
    expect(tab()).toBe("Now");
    expect(status()).toEqual(["subsession-foot"]);
    expect(talk()).toEqual(["nothing"]);
    expect(q("subsession-now")).toBeNull();
  });
  it("over the conversation, what the task asks comes before its step, and leads to where its button is", async () => {
    await open(task({ status: "finished", working: false, ownerAction: "Merge #3", reportSeq: 1 }), first);
    await choose("talk");
    expect(q("subsession-now")!.dataset.now).toBe("ask");
    expect(q("subsession-now")!.textContent).toBe("Merge #3");
    expect(q("subsession-now")!.querySelector("button")!.hasAttribute("aria-expanded")).toBe(false);
    await press(q("subsession-now")!.querySelector("button"));
    expect(tab()).toBe("Now");
    expect(status().slice(0, 2)).toEqual(["subsession-ask", "subsession-report"]);
  });
  it("a message sent is shown at the end of the conversation; a report that comes is a marker there, and never takes the one being read from under its reader", async () => {
    read.detail = detailOf(done, first);
    let sent: (task: WebSubsession) => void = () => {};
    const view = (summary: WebSubsession, revision: number) => <SubsessionView key="write" summary={summary} revision={revision} onBack={() => {}} send={() => new Promise<WebSubsession>((resolve) => { sent = resolve; })} />;
    const reads = async (summary: WebSubsession, over: Partial<WebSubsessionDetail>) => { read.detail = detailOf(summary, over); await act(async () => { root.render(view(summary, summary.revision)); }); await act(async () => {}); };
    await act(async () => { root.render(view(done, 1)); });
    expect(tab()).toBe("Now");
    await write("One more thing");
    // Sent from what it is now: the conversation is shown, the message at its end.
    expect(tab()).toBe("Conversation");
    expect(talk()).toEqual(["owner", "report", "owner"]);
    expect(last().textContent).toContain("One more thing");
    const conversation = [...said, { seq: 2, at: 6, from: "owner" as const, kind: "message" as const, text: "One more thing" }];
    read.detail = detailOf({ ...done, revision: 2 }, { ...first, conversation });
    await act(async () => { sent({ ...done, revision: 2 }); });
    // The send, the bubble marked sent, then the read it asks for.
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(talk()).toEqual(["owner", "report", "owner", "subsession-answering"]);
    expect(last().textContent).toBe(i18n.t("tasks:subsession.sent"));
    await reads({ ...done, answering: true, revision: 3 }, { ...first, conversation });
    expect(last().textContent).toBe("Looking at it");
    // It reports again while the conversation is shown: a marker at its end, and the tab of the other part says so.
    const two = { conversation, report: "Done again.", reportRound: 2, reportAfter: 2, pastReports: [{ round: 1, after: 1, text: "All done." }] };
    await reads({ ...done, revision: 4 }, two);
    expect(talk()).toEqual(["owner", "report", "owner", "report"]);
    expect(last().textContent).toContain("Report 2");
    expect(q("subsession-scroll")!.textContent).not.toContain("Done again.");
    expect(q("subsession-unseen")).not.toBeNull();
    expect(q("subsession-tab-status")!.textContent).toBe("NowNew report");
    // Nobody was reading the old one: the new one is what is shown, the old one a press away.
    await choose("status");
    expect(q("subsession-unseen")).toBeNull();
    expect(report().dataset.round).toBe("2");
    expect(report().textContent).toContain("Done again.");
    await press(foot(/^1 earlier report$/));
    expect(earlier().map((el) => el.dataset.report)).toEqual(["r1"]);
    // A third comes while the second is being read: the second stays, and the third is offered over it.
    const three = { conversation, report: "Third time.", reportRound: 3, reportAfter: 2, pastReports: [...two.pastReports, { round: 2, after: 2, text: "Done again." }] };
    await reads({ ...done, revision: 5 }, three);
    expect(report().dataset.round).toBe("2");
    expect(report().textContent).toContain("Done again.");
    expect(report().textContent).not.toContain("Third time.");
    expect(q("subsession-offer")!.textContent).toBe("New report");
    expect(q("subsession-unseen")).toBeNull();
    // A fourth: the second stays, and the fourth is the one offered; the third is among the earlier ones.
    await reads({ ...done, revision: 6 }, { conversation, report: "Fourth.", reportRound: 4, reportAfter: 2, pastReports: [...three.pastReports, { round: 3, after: 2, text: "Third time." }] });
    expect(report().dataset.round).toBe("2");
    expect(earlier().map((el) => el.dataset.report)).toEqual(["r3", "r1"]);
    await press(earlier()[1]!.querySelector("button"));
    expect(earlier()[1]!.textContent).toContain("All done.");
    await press(q("subsession-offer"));
    expect(report().textContent).toContain("Fourth.");
    expect(q("subsession-offer")).toBeNull();
    expect(earlier().map((el) => el.dataset.report)).toEqual(["r3", "r2", "r1"]);
    // Opened again: the latest.
    await open({ ...done, revision: 6 }, { conversation, report: "Fourth.", reportRound: 4, reportAfter: 2, pastReports: [...three.pastReports, { round: 3, after: 2, text: "Third time." }] });
    expect(report().dataset.round).toBe("4");
  });
  it("draws none of its rows again when only the list was read again", async () => {
    read.detail = detailOf(done, first);
    const view = (revision: number) => <SubsessionView key="calm" summary={{ ...done }} revision={revision} onBack={() => {}} done={async () => done} />;
    await act(async () => { root.render(view(1)); });
    const records: MutationRecord[] = [];
    const watch = new MutationObserver((changes) => { records.push(...changes); });
    watch.observe(host.querySelector("[data-testid=subsession-scroll]")!, { subtree: true, childList: true, attributes: true, characterData: true });
    read.detail = structuredClone(read.detail);
    await act(async () => { root.render(view(2)); });
    await act(async () => {});
    records.push(...watch.takeRecords());
    expect(records).toEqual([]);
    watch.disconnect();
  });
});
