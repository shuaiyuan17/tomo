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
const openHistory = () => press(q("subsession-history")!.querySelector("button"));

// How full an opened task's context window is: under "So far", and on its state line once it is filling up.
describe("a task's context usage in its opened view", () => {
  it("is under So far with what the task runs on, not on the state line", async () => {
    await open(task({ context: { used: 222_000, max: 1_000_000 } }), { conversation: [{ seq: 1, at: 5, from: "owner", kind: "message", text: "Go on" }] });
    expect(q("subsession-context")).toBeNull();
    await openHistory();
    expect(q("subsession-runs-on")!.textContent).toContain("Context: 222k / 1M");
    expect(q("subsession-runs-on")!.textContent).toContain("Opus 5.5");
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
  const texts = (html: string) => [...html.matchAll(/<li[^>]*data-kind="([a-z]+)"[^>]*>.*?<span class="min-w-0[^"]*">(.*?)<\/span>/g)].map((m) => [m[1], m[2]]);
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
    expect(ask.querySelector("p")!.className).toContain("text-[13px]");
    expect(q("subsession-state")!.textContent).toMatch(/^Needs you/);
    expect(ask.nextElementSibling!.getAttribute("aria-label")).toBe("Report");
    expect(ask.querySelector("[data-testid=subsession-done] button")!.textContent).toBe("Done");
  });
  it("once done, it stays, greyed: its button can be neither seen nor pressed, and keeps its room", async () => {
    read.detail = detailOf(needsYou, shown);
    const done = vi.fn(async () => task({ status: "finished", working: false }));
    await act(async () => { root.render(<SubsessionView key="done" summary={needsYou} revision={1} onBack={() => {}} done={done} />); });
    await press(q("subsession-done")!.querySelector("button"));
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

// The page, top to bottom: "So far", then what it is about, in the order it was said.
describe("an opened task's page", () => {
  const rows = () => [...host.querySelectorAll("[data-testid=subsession-scroll] > ol > li")].map((li) => {
    const el = li.hasAttribute("data-testid") ? li : li.firstElementChild!, inner = el.querySelector("section[aria-label]");
    return el.getAttribute("data-testid") ?? el.getAttribute("data-from") ?? (el.getAttribute("aria-label") ?? inner?.getAttribute("aria-label"));
  });
  const last = () => host.querySelector("[data-testid=subsession-scroll] > ol > li:last-child")!;
  const said = [{ seq: 1, at: 5, from: "owner" as const, kind: "message" as const, text: "Go on" }];
  const done = task({ status: "finished", working: false });
  const first = { report: "All done.", reportRound: 1, reportAfter: 1, conversation: said };
  const write = async (text: string) => {
    const box = host.querySelector("textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  };

  it("of a finished task: its report; the brief, the steps and what was said before are in one line that opens", async () => {
    await open(done, { ...first, doneSteps: [{ at: 2, text: "Read the README", result: "It is a CLI" }] });
    expect(rows()).toEqual(["subsession-history", "Report"]);
    expect(q("subsession-history")!.textContent).toBe("So farIts step done, 1 message");
    await openHistory();
    const history = q("subsession-history")!;
    expect(history.querySelector("section[aria-label=Brief]")!.textContent).toContain("Read it and say what it is for.");
    expect(q("subsession-steps")!.textContent).toContain("Read the README · It is a CLI");
    expect(q("subsession-said")!.textContent).toContain("Go on");
  });
  it("of a working one: the owner's last words, then its plan, the steps done in one line", async () => {
    await open(task(), { conversation: said, doneSteps: [{ at: 2, text: "Read the README" }], plan: [{ text: "Write it up", status: "in_progress" }, { text: "Send it", status: "pending" }] });
    expect(rows()).toEqual(["subsession-history", "owner", "subsession-plan"]);
    const plan = q("subsession-plan")!;
    expect(plan.textContent).toContain("1 step done");
    expect(plan.textContent).not.toContain("Read the README");
    expect(plan.textContent).toContain("1 of 3 steps done");
    await press(plan.querySelector("button"));
    expect(plan.textContent).toContain("Read the README");
  });
  it("with nothing said yet, opens So far: the brief is all there is", async () => {
    await open(task());
    expect(rows()).toEqual(["subsession-history"]);
    expect(q("subsession-history")!.textContent).toContain("Read it and say what it is for.");
  });
  it("says a sent message is with the task, and that it looks at it, until it answers", async () => {
    read.detail = detailOf(done, first);
    let sent: (task: WebSubsession) => void = () => {};
    const view = (summary: WebSubsession, revision: number) => <SubsessionView key="write" summary={summary} revision={revision} onBack={() => {}} send={() => new Promise<WebSubsession>((resolve) => { sent = resolve; })} />;
    await act(async () => { root.render(view(done, 1)); });
    await write("One more thing");
    expect(rows()).toHaveLength(3);
    expect(last().textContent).toContain("One more thing");
    const conversation = [...said, { seq: 2, at: 6, from: "owner" as const, kind: "message" as const, text: "One more thing" }];
    read.detail = detailOf({ ...done, revision: 2 }, { ...first, conversation });
    await act(async () => { sent({ ...done, revision: 2 }); });
    // The send, the bubble marked sent, then the read it asks for.
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(rows()).toEqual(["subsession-history", "Report", "owner", "subsession-answering"]);
    expect(last().textContent).toBe(i18n.t("tasks:subsession.sent"));
    read.detail = detailOf({ ...done, answering: true, revision: 3 }, { ...first, conversation });
    await act(async () => { root.render(view({ ...done, answering: true, revision: 3 }, 3)); });
    await act(async () => {});
    expect(last().textContent).toBe("Looking at it");
    // It reports again while the page is open: the new report is last, and the old one stays where it was, open.
    read.detail = detailOf({ ...done, revision: 4 }, { conversation, report: "Done again.", reportRound: 2, reportAfter: 2, pastReports: [{ round: 1, after: 1, text: "All done." }] });
    await act(async () => { root.render(view({ ...done, revision: 4 }, 4)); });
    await act(async () => {});
    expect(rows()).toEqual(["subsession-history", "Report", "owner", "Report"]);
    expect(last().textContent).toContain("Done again.");
    expect(host.textContent).toContain("All done.");
    // Opened again: it is about the new one, and the old one is a line under So far.
    await open({ ...done, revision: 4 }, { conversation, report: "Done again.", reportRound: 2, reportAfter: 2, pastReports: [{ round: 1, after: 1, text: "All done." }] });
    expect(rows()).toEqual(["subsession-history", "Report"]);
    expect(q("subsession-history")!.textContent).toBe("So farReport 1, 2 messages");
    await openHistory();
    expect([...q("subsession-said")!.querySelectorAll("ol > li")].map((li) => li.textContent)).toEqual([expect.stringContaining("Go on"), "Report 1", expect.stringContaining("One more thing")]);
    await press(q("subsession-earlier-report")!.querySelector("button"));
    expect(q("subsession-earlier-report")!.textContent).toContain("All done.");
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
