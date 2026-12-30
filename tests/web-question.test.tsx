// @vitest-environment happy-dom
/**
 * A question with options on the page: the options as rows under it while it is
 * open, one quiet line once it is settled, whoever settled it; what the keyboard
 * and a screen reader get of it; and the owner's pick, which has no bubble of
 * its own where its question shows.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebDecision } from "../src/web/decision-protocol.js";
import type { HistoryMessage, WebRequest } from "../src/web/protocol.js";
import { parseHistory, RecordedMessage, rowHidden, type RowActions } from "../web/src/conversation-rows.js";
import { i18n } from "../web/src/i18n/index.js";
import { pendingUserMessages } from "../web/src/pending.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); await i18n.changeLanguage("en"); });

const OPEN: WebDecision = { id: 4, sessionId: "s", question: "Which **place**?", options: [{ label: "The barn", detail: "seats sixty" }, { label: "<b>The hall</b>" }], recommended: 0, state: "open" };
const choose = vi.fn<RowActions["choose"]>(async () => {});
const actions: RowActions = { startReply() {}, react() {}, resend() {}, dismiss() {}, confirmDismiss() {}, showMessage() {}, choose };
const asked = (decision: WebDecision): HistoryMessage => ({ id: "m1", role: "assistant", content: "Which **place**?\n1. The barn\n2. The hall\nReply with a number, or just say.", timestamp: 60_000, channel: "web", decision });
async function show(over: Partial<WebDecision> = {}): Promise<void> {
  const decision = { ...OPEN, ...over }, message = asked(decision);
  await act(async () => { root.render(<RecordedMessage message={message} parsed={parseHistory([message])[0]!.parsed} decision={decision} reactions={[]} pilled={false} showTime showChannel flash={false} confirming={false}
    receipts={false} agent="Tomo" group={false} writable live sessionId="s" actions={actions} />); });
}
const group = () => host.querySelector<HTMLElement>('[role="group"]')!;
const rows = () => [...group().querySelectorAll<HTMLButtonElement>("[data-option]")];
const answer = () => group().querySelector<HTMLButtonElement>("[data-answer]");
const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
beforeEach(() => { choose.mockReset(); choose.mockResolvedValue(undefined); });

it("puts the options under the question as buttons, as plain text, and not the numbered text a chat gets", async () => {
  await show({ task: { title: "Book the venue" } });
  expect(host.querySelector('[data-slot="question"]')!.textContent).toBe("Which **place**?");
  expect(host.querySelector('[data-slot="question-task"]')!.textContent).toBe("Task “Book the venue”");
  expect(host.textContent).not.toContain("Reply with a number");
  expect(rows().map((row) => [row.textContent, row.disabled])).toEqual([["The barnRecommendedseats sixty", false], ["<b>The hall</b>", false]]);
  expect(group().getAttribute("aria-label")).toBe("Which **place**?");
});

it("sends which option on a click, once, and shows it picked meanwhile", async () => {
  let arrived!: () => void;
  choose.mockReturnValue(new Promise<void>((resolve) => { arrived = resolve; }));
  await show();
  await act(async () => { rows()[1]!.click(); });
  expect(choose.mock.calls.map(([decision, option]) => [decision.id, option])).toEqual([[4, 1]]);
  expect(answer()!.textContent).toContain("The hall");
  await act(async () => { rows()[0]?.click(); rows()[1]?.click(); });
  expect(choose).toHaveBeenCalledTimes(1);
  await show({ state: "picked", picked: [1], answeredOn: "web" });
  await act(async () => { arrived(); });
  expect(group().dataset.state).toBe("picked");
});

it("gives the options back with a line, said aloud, when the pick did not get through, and takes the next", async () => {
  choose.mockRejectedValueOnce(new Error("offline"));
  await show();
  const said = host.querySelector('[role="status"]')!;
  expect(said.textContent).toBe("");
  await act(async () => { rows()[0]!.click(); });
  expect(said.textContent).toBe("Not sent. Choose again.");
  expect(group().dataset.state).toBe("open");
  await act(async () => { rows()[0]!.click(); });
  expect(choose).toHaveBeenCalledTimes(2);
  expect(said.textContent).toBe("");
});

it("shows what settled it, wherever that was, over its own late pick", async () => {
  choose.mockResolvedValue(undefined);
  await show();
  await act(async () => { rows()[0]!.click(); });
  await show({ state: "picked", picked: [1], answeredOn: "imessage" });
  expect(answer()!.textContent).toBe("<b>The hall</b> (chosen) · iMessage");
  for (const [state, words, zh] of [["typed", "Answered in words", "打字回答了"], ["withdrawn", "No answer needed", "不用回答了"]] as const) {
    await i18n.changeLanguage("en");
    await show({ state });
    expect([group().dataset.state, answer()!.textContent]).toEqual([state, words]);
    await act(async () => { await i18n.changeLanguage("zh-Hans"); });
    expect(answer()!.textContent).toBe(zh);
  }
});

it("opens again to what the options were, which can be read and not picked", async () => {
  await show({ state: "picked", picked: [0], answeredOn: "web" });
  expect(answer()!.getAttribute("aria-expanded")).toBe("false");
  expect(host.textContent).not.toContain("The hall");
  await act(async () => { answer()!.click(); });
  expect(answer()!.getAttribute("aria-expanded")).toBe("true");
  expect(rows().map((row) => row.disabled)).toEqual([false, true]);
  expect(host.textContent).toContain("seats sixty");
  expect(choose).not.toHaveBeenCalled();
});

it("moves between the options with the arrow keys, round the ends, and keeps the focus on the question once it is settled elsewhere", async () => {
  await show();
  rows()[0]!.focus();
  await press("ArrowDown");
  expect(document.activeElement).toBe(rows()[1]);
  await press("ArrowDown");
  expect(document.activeElement).toBe(rows()[0]);
  await press("ArrowUp");
  expect(document.activeElement).toBe(rows()[1]);
  await show({ state: "withdrawn" });
  expect(document.activeElement).toBe(answer());
});

it("is said aloud, in the page's words, when it is settled while the reader is elsewhere, and takes no focus", async () => {
  await show();
  const said = host.querySelector('[role="status"]')!;
  expect(said.textContent).toBe("");
  await show({ state: "picked", picked: [0], answeredOn: "imessage" });
  expect(said.textContent).toBe("The barn (chosen) · iMessage");
  await show({ state: "withdrawn" });
  expect(said.textContent).toBe("No answer needed");
  await act(async () => { await i18n.changeLanguage("zh-Hans"); });
  await show({ state: "typed" });
  expect(said.textContent).toBe("打字回答了");
  expect(said.querySelector(":scope > :not(.sr-only)")).toBeNull();
  expect(document.activeElement).toBe(document.body);
});

it("says nothing of a question that was over before the page showed it", async () => {
  await show({ state: "withdrawn" });
  expect(host.querySelector('[role="status"]')!.textContent).toBe("");
});

it("leaves the owner's pick to its question, and shows its words where the question is not on the page", async () => {
  const pick: HistoryMessage = { id: "m2", role: "user", content: '[The owner picked option 1, "The barn", as their answer to the question "Which place?".]', timestamp: 61_000, channel: "web", requestId: "r1",
    picked: { id: 4, question: "Which place?", options: [0], labels: ["The barn"] } };
  const { parsed } = parseHistory([pick])[0]!;
  expect([rowHidden("user", parsed, true, false), rowHidden("user", parsed, false, false)]).toEqual([true, false]);
  await act(async () => { root.render(<RecordedMessage message={pick} parsed={parsed} reactions={[]} pilled={false} showTime showChannel flash={false} confirming={false}
    receipts={false} agent="Tomo" group={false} writable live sessionId="s" actions={actions} />); });
  expect(host.textContent).toContain("The barn");
  expect(host.textContent).not.toContain("The owner picked");
  const request: WebRequest = { requestId: "r2", state: "queued", sessionId: "s", timestamp: 1, text: "2", picked: true };
  expect(pendingUserMessages([request], { messages: [] } as never, "s")).toEqual([]);
});
