// @vitest-environment happy-dom
/**
 * What the owner's main conversation left a project, on the project's page: a quiet line that says
 * where it came from, drawn by the record's mark (never by its words), its first lines shown and
 * the rest on demand. It is no message of the coordinator's and takes no reply or reaction.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HistoryMessage } from "../src/web/protocol.js";
import { parseHistory, RecordedMessage, type RowActions } from "../web/src/conversation-rows.js";
import { i18n } from "../web/src/i18n/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
beforeEach(async () => {
  // No layout here: a text of more than three lines is taller than its clamped box.
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return (this.textContent ?? "").split("\n").length > 3 ? 80 : 0; });
  await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); await i18n.changeLanguage("en"); });

const actions: RowActions = { startReply() {}, react() {}, resend() {}, dismiss() {}, confirmDismiss() {}, showMessage() {}, choose: async () => {} };
const LONG = ["Compare the three venues and say which is cheapest.", "Count the deposit, the cleaning fee and the parking.", "Leave out the one by the river.", "Say what you could not find out."].join("\n");
async function shown(message: HistoryMessage): Promise<HTMLElement> {
  const [entry] = parseHistory([message]);
  await act(async () => { root.render(<RecordedMessage message={message} parsed={entry!.parsed} reactions={[]} pilled={false} showTime showChannel flash={false} confirming={false}
    receipts={false} agent="Tomo" group={false} writable live sessionId="space:1" actions={actions} />); });
  return host;
}
const record = (over: Partial<HistoryMessage> = {}): HistoryMessage => ({ id: "m1", role: "assistant", content: LONG, timestamp: 60_000, channel: "app", ...over });

it("is a quiet line that names the main conversation, cut to its first lines until asked for whole", async () => {
  const row = (await shown(record({ fromMain: true }))).querySelector<HTMLElement>('[data-slot="main-line"]')!;
  // Named in text a screen reader reads, not as the agent's message.
  expect(row.querySelector('[data-slot="main-line-source"]')!.textContent).toBe("From the main conversation");
  expect(row.querySelector(".sr-only")).toBeNull();
  expect(row.textContent).not.toContain("Tomo");
  const text = row.querySelector<HTMLElement>('[data-slot="main-line-text"]')!;
  expect(text.textContent).toBe(LONG);
  expect(text.className).toMatch(/\bline-clamp-3\b/);
  expect(text.className).toMatch(/\btext-muted-foreground\b/);
  // No frame, no bar, no reply or reaction of its own.
  expect(row.innerHTML).not.toMatch(/\bborder(-[a-z]+)?\b|\bbg-/);
  expect(row.querySelectorAll("button")).toHaveLength(1);
  const more = row.querySelector("button")!;
  expect([more.textContent, more.getAttribute("aria-expanded")]).toEqual(["Show all", "false"]);
  await act(async () => { more.click(); });
  expect(text.className).not.toMatch(/line-clamp/);
  expect([more.textContent, more.getAttribute("aria-expanded")]).toEqual(["Show less", "true"]);
  await i18n.changeLanguage("zh-Hans");
  await shown(record({ fromMain: true, id: "m2" }));
  expect(host.querySelector('[data-slot="main-line-source"]')!.textContent).toBe("来自主会话");
});

it("is told by the record's mark alone: the same words without it are the agent's message, and a short one has nothing to open", async () => {
  expect((await shown(record())).querySelector('[data-slot="main-line"]')).toBeNull();
  expect(host.querySelector(".markdown")!.textContent).toContain("Compare the three venues");
  const row = (await shown(record({ fromMain: true, content: "Book the hall." }))).querySelector('[data-slot="main-line"]')!;
  expect(row.querySelector("button")).toBeNull();
});

it("renders the markdown the main conversation wrote, in the line's own muted type, and no raw HTML", async () => {
  const content = "Merge `release/2.1` **after** the tests pass:\n- tag it\n- tell the owner\n<img src=x onerror=alert(1)>";
  const text = (await shown(record({ fromMain: true, content }))).querySelector<HTMLElement>('[data-slot="main-line-text"]')!;
  expect(text.querySelector("code")!.textContent).toBe("release/2.1");
  expect(text.querySelector("strong")!.textContent).toBe("after");
  expect([...text.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["tag it", "tell the owner"]);
  expect(text.textContent).not.toMatch(/[`*]/);
  expect(text.querySelector("img")).toBeNull();
  expect(text.className).toMatch(/\bmain-line-text\b/);
  expect(text.className).toMatch(/\btext-muted-foreground\b/);
});
