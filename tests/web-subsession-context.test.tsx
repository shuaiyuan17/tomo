// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebSubsession, WebSubsessionDetail } from "../src/web/protocol.js";

const read = vi.hoisted(() => ({ detail: undefined as unknown }));
vi.mock("../web/src/api.js", async (original) => ({ ...await original<typeof import("../web/src/api.js")>(), api: async () => read.detail }));

import { SubsessionView, Updates } from "../web/src/subsession-view.js";
import { askEndsConversation, reportLeads, subsessionChatRows } from "../web/src/subsessions.js";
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

// An opened task says how full its context window is at the end of its state line ("Working · Context: 222k / 1M").
describe("a task's context usage in its opened view", () => {
  it("ends the state line, in words, with no bar of its own", () => {
    const view = header(task({ context: { used: 222_000, max: 1_000_000 } }));
    expect(stateLine(view)).toBe("Working · Context: 222k / 1M");
    expect(view).not.toContain('role="progressbar"');
    expect(view).not.toContain("data-high");
  });

  it("shows nothing when the server sends no reading (an older one, a task that has not run)", () => {
    const view = header(task());
    expect(view).not.toContain("subsession-context");
    expect(stateLine(view)).toBe("Working");
  });

  it("shows the count alone when the window is not known, and turns to the warn colour from four fifths of it", async () => {
    expect(header(task({ context: { used: 222_000 } }))).toContain(">Context: 222k<");
    await open(task({ context: { used: 799_000, max: 1_000_000 } }));
    expect(q("subsession-context")!.className).not.toContain("text-warn");
    await open(task({ context: { used: 800_000, max: 1_000_000 } }));
    expect(q("subsession-context")!.textContent).toBe("Context: 800k / 1M");
    expect(q("subsession-context")!.className).toContain("text-warn");
    expect(q("subsession-context")!.hasAttribute("data-high")).toBe(true);
  });

  it("reads in the owner's language", async () => {
    await i18n.changeLanguage("zh-Hans");
    expect(header(task({ context: { used: 42_000, max: 1_000_000 } }))).toContain("上下文：42k / 1M");
  });
});

// Each compaction is a line of "Decisions and updates", where it happened among them.
describe("a task's compactions among its decisions and updates", () => {
  const texts = (html: string) => [...html.matchAll(/<li[^>]*data-kind="([a-z]+)"[^>]*>.*?<span class="min-w-0[^"]*">(.*?)<\/span>/g)].map((m) => [m[1], m[2]]);
  it("stand in time order, newest first, each with its sizes", () => {
    const html = renderToStaticMarkup(<Updates roomy updates={[{ at: 30, kind: "update", text: "Chose B" }, { at: 10, kind: "update", text: "Read the code" }]}
      compactions={[{ at: 5, by: "auto", before: 368_000, after: 40_000 }, { at: 20, by: "main", before: 222_000 }, { at: 40, by: "limit" }]} />);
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
  it("is its own paragraph at text size, out of the small state line, and Done is the next thing after it", async () => {
    await open(needsYou, { report: "All done." });
    const ask = q("subsession-ask")!;
    expect(ask.textContent).toBe("Review PR #3 and merge it");
    expect(ask.className).toContain("text-[13px]");
    expect(ask.className).toContain("text-foreground");
    expect(q("subsession-state")!.textContent).toBe("Needs you");
    expect(ask.nextElementSibling).toBe(q("subsession-done"));
    expect(q("subsession-done")!.querySelector("button")!.textContent).toBe("Done");
  });
  it("a waiting task's question is there, with no Done (answering it is writing to it)", async () => {
    const waiting = task({ status: "waiting", waitingOn: "owner", working: false, ask: "Which of the two layouts?" });
    await open(waiting);
    expect(q("subsession-ask")!.textContent).toBe("Which of the two layouts?");
    expect(q("subsession-done")).toBeNull();
  });
  it("a paused task asked nothing: why it waits is the harness's wording, small on the state line, not a paragraph of the task's", async () => {
    const paused = task({ status: "waiting", waitingOn: "owner", working: false });
    await open(paused, { waitingReason: "the weekly quota window is at 92%" });
    expect(q("subsession-ask")).toBeNull();
    expect(q("subsession-state")!.textContent).toBe("Waiting for you · the weekly quota window is at 92%");
    expect(q("subsession-reason")!.closest("p")).toBe(q("subsession-state"));
    // With a question, the reason (the same question in the harness's words) is not said as well.
    await open({ ...paused, ask: "Which one?" }, { waitingReason: "asked the owner (through the main session): Which one?" });
    expect(q("subsession-reason")).toBeNull();
    expect(q("subsession-ask")!.textContent).toBe("Which one?");
  });
  it("is left out while the conversation ends with the same question, whole", async () => {
    const waiting = task({ status: "waiting", waitingOn: "owner", working: false, ask: "Which of the two layouts? The first keeps…" });
    await open(waiting, { conversation: [{ seq: 1, at: 5, from: "task", kind: "ask", text: "Which of the two layouts?\nThe first keeps the header, the second drops it." }] });
    expect(q("subsession-ask")).toBeNull();
    expect(q("subsession-state")!.textContent).toBe("Waiting for you");
    // The owner answered and it asked nothing new since; or it said something else last: the header says it.
    expect(askEndsConversation("Which?", [{ from: "task", kind: "ask", text: "Which?" }, { from: "owner", kind: "message", text: "The first" }])).toBe(true);
    expect(askEndsConversation("Which?", [{ from: "task", kind: "ask", text: "Which?" }, { from: "task", kind: "notify", text: "Still here" }])).toBe(false);
    expect(askEndsConversation("Which?", [{ from: "task", kind: "ask", text: "Something else" }])).toBe(false);
    expect(askEndsConversation("Which?", [])).toBe(false);
    expect(askEndsConversation(undefined, [{ from: "task", kind: "ask", text: "Which?" }])).toBe(false);
  });
  it("no other task has the paragraph", async () => {
    await open(task({ status: "finished", working: false }), { report: "All done." });
    expect(q("subsession-ask")).toBeNull();
  });
});

// A finished task is read from its report: first, above the brief.
describe("a finished task's report", () => {
  const kinds = () => [...host.querySelectorAll("[data-testid=subsession-scroll] > ol > li > *")].map((el) => el.getAttribute("aria-label") ?? el.getAttribute("data-from") ?? el.getAttribute("data-testid"));
  const conversation = [{ seq: 1, at: 5, from: "owner" as const, kind: "message" as const, text: "Go on" }];
  it("comes first, then the brief and what was said", async () => {
    await open(task({ status: "finished", working: false }), { report: "All done.", conversation, earlierReports: [{ seq: 1, text: "Half done." }] });
    expect(kinds()).toEqual(["Report", "Brief", "owner", "Earlier report #1"]);
  });
  it("stays where it arrived when the task finishes while it is looked at, and leads the next time it is opened", async () => {
    const summary = task({ status: "active" });
    read.detail = detailOf(summary, { conversation });
    const view = (shown: WebSubsession, revision: number) => <SubsessionView key="same" summary={shown} revision={revision} onBack={() => {}} />;
    await act(async () => { root.render(view(summary, 1)); });
    expect(kinds()).toEqual(["Brief", "owner"]);
    const done = { ...summary, status: "finished" as const, working: false, revision: 2 };
    read.detail = detailOf(done, { conversation, report: "All done." });
    await act(async () => { root.render(view(done, 2)); });
    await act(async () => {});
    expect(kinds()).toEqual(["Brief", "owner", "Report"]);
    await open(done, { conversation, report: "All done." });
    expect(kinds()).toEqual(["Report", "Brief", "owner"]);
  });
  it("once the owner writes to the task, the answer comes at the end, and a new report arrives there too", async () => {
    const done = task({ status: "finished", working: false });
    read.detail = detailOf(done, { conversation, report: "All done." });
    let sent: (task: WebSubsession) => void = () => {};
    await act(async () => { root.render(<SubsessionView key="write" summary={done} revision={1} onBack={() => {}} send={() => new Promise<WebSubsession>((resolve) => { sent = resolve; })} />); });
    expect(kinds()).toEqual(["Report", "Brief", "owner"]);
    const box = host.querySelector("textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "One more thing"); box.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(kinds().slice(0, 3)).toEqual(["Report", "Brief", "owner"]);
    expect(kinds()).toHaveLength(4);
    // Sent, read back, and the task answers: still in order, the answer last.
    read.detail = detailOf({ ...done, status: "active", revision: 2 }, { report: "All done.", conversation: [...conversation,
      { seq: 2, at: 6, from: "owner", kind: "message", text: "One more thing" }, { seq: 3, at: 7, from: "task", kind: "reply", text: "On it." }] });
    await act(async () => { sent({ ...done, status: "active", revision: 2 }); });
    await act(async () => {});
    expect(kinds().slice(0, 3)).toEqual(["Report", "Brief", "owner"]);
    expect(host.querySelector("[data-testid=subsession-scroll] > ol > li:last-child")!.textContent).toContain("On it.");
    // It finishes again while the view is open: the new report is the last thing, the one that led is an earlier one among what was said.
    const again = { ...done, revision: 3 };
    read.detail = detailOf(again, { report: "Done again.", earlierReports: [{ seq: 1, text: "All done." }], conversation: [...conversation,
      { seq: 2, at: 6, from: "owner", kind: "message", text: "One more thing" }, { seq: 3, at: 7, from: "task", kind: "reply", text: "On it." }] });
    await act(async () => { root.render(<SubsessionView key="write" summary={again} revision={3} onBack={() => {}} send={async () => again} />); });
    await act(async () => {});
    expect(kinds()).toEqual(["Brief", "owner", "owner", "task", "Earlier report #1", "Report"]);
  });
  it("stays at the end while the task is still open", async () => {
    await open(task({ status: "active" }), { report: "A report from before it was reopened.", conversation });
    expect(kinds()).toEqual(["Brief", "owner", "Report"]);
  });
  it("only the latest report moves, and nothing is lost or doubled", () => {
    const rows = subsessionChatRows(detailOf(task(), { report: "All done.", conversation, earlierReports: [{ seq: 1, text: "Half done." }] }), [{ requestId: "r1", text: "thanks", state: "sending" }]);
    expect(reportLeads(rows).map((row) => row.key)).toEqual(["report", "brief", "e1", "report1", "pr1"]);
    const none = subsessionChatRows(detailOf(task(), { conversation }), []);
    expect(reportLeads(none)).toEqual(none);
  });
});
