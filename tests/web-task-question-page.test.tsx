// @vitest-environment happy-dom
/**
 * A task's question with options on the task's page: at the top of what the
 * task is now, said once, and gone with the wait it belongs to. The question's
 * own rows are web-question.test.tsx's.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebDecision } from "../src/web/decision-protocol.js";
import type { WebSubsession, WebSubsessionDetail } from "../src/web/protocol.js";

const read = vi.hoisted(() => ({ detail: undefined as unknown }));
vi.mock("../web/src/api.js", async (original) => ({ ...await original<typeof import("../web/src/api.js")>(), api: async () => read.detail }));
import { SubsessionView } from "../web/src/subsession-view.js";
import type { ChooseOption } from "../web/src/question.js";
import { i18n } from "../web/src/i18n/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const decision: WebDecision = { id: 7, sessionId: "s", question: "Which place?", task: { title: "Book the venue" }, options: [{ label: "The barn" }, { label: "The hall" }], state: "open" };
const picked: WebDecision = { ...decision, state: "picked", picked: [1], answeredOn: "imessage" };
const summary = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s1", title: "Book the venue", status: "waiting", waitingOn: "owner", working: false, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true, ...over });
const waits: Partial<WebSubsessionDetail> = { waitingReason: "asked the main session: Which place?", decision };
let choose: ReturnType<typeof vi.fn<ChooseOption>>;
let revision = 0;
async function show(task: WebSubsession, detail: Partial<WebSubsessionDetail>, decisions: Record<number, WebDecision> = {}): Promise<void> {
  read.detail = { ...task, brief: "Book it.", conversation: [{ seq: 1, at: 1, from: "task", kind: "ask", text: "Which place?" }], ...detail };
  revision++;
  await act(async () => { root.render(<SubsessionView summary={task} revision={revision} onBack={() => {}} decisions={decisions} choose={choose} />); });
}
beforeEach(() => { choose = vi.fn<ChooseOption>(async () => {}); });
const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const group = () => at("subsession-status")!.querySelector<HTMLElement>('[data-slot="question-options"]');

it("leads what the task is now, which the page opens on, under the task's one title", async () => {
  await show(summary(), waits);
  expect(at("subsession-talk-toggle")!.getAttribute("aria-pressed")).toBe("false");
  expect(at("subsession-talk")!.className).toContain("hidden");
  expect(at("subsession-status")!.querySelector("[data-status-parts]")!.previousElementSibling).toBe(at("subsession-question"));
  expect(group()!.dataset.state).toBe("open");
  expect(host.querySelector('[data-slot="question-task"]')).toBeNull();
  // Said once: not again in a line over the page, nor as the reason the task waits.
  expect(at("subsession-need")).toBeNull();
  expect(at("subsession-reason")).toBeNull();
  expect(at("subsession-waiting")).toBeNull();
  expect(at("subsession-state")!.textContent).toContain("Waiting for you");
});

it("asks nothing of the owner while Tomo has not put it to them, and can be answered", async () => {
  const waiting = summary();
  delete waiting.waitingOn;
  await show(waiting, waits);
  expect(at("subsession-state")!.textContent).not.toContain("Waiting for you");
  await act(async () => { group()!.querySelectorAll<HTMLButtonElement>("[data-option]")[1]!.click(); });
  expect(choose).toHaveBeenCalledTimes(1);
  expect(choose.mock.calls[0]).toMatchObject([{ id: 7 }, 1]);
});

it("shows an answer given elsewhere as soon as the page hears of it, and goes when the task goes on, with the keyboard kept on the page", async () => {
  await show(summary(), waits);
  group()!.querySelector<HTMLButtonElement>("[data-option]")!.focus();
  await show(summary(), waits, { 7: picked });
  expect(group()!.dataset.state).toBe("picked");
  expect(document.activeElement?.textContent).toContain("The hall");
  const active = summary({ status: "active", working: true });
  delete active.waitingOn;
  await show(active, {}, { 7: picked });
  await vi.waitFor(() => expect(group()).toBeNull());
  expect(document.activeElement).toBe(at("subsession-status-scroll"));
});

it("is not there on a page that cannot send a pick", async () => {
  read.detail = { ...summary(), brief: "b", conversation: [], ...waits };
  await act(async () => { root.render(<SubsessionView summary={summary()} revision={99} onBack={() => {}} />); });
  expect(at("subsession-status")!.textContent).toContain("Brief");
  expect(group()).toBeNull();
});
