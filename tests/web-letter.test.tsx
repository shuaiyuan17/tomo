// @vitest-environment happy-dom
/**
 * What the main conversation or another project left a project, on the project's page: a letter whose
 * head says who wrote it and to whom, drawn by the record's mark (never by its words), its first lines
 * shown and the rest on demand. It is no message of the coordinator's and takes no reply or reaction.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HistoryMessage, WebSession } from "../src/web/protocol.js";
import { ActivityEnvProvider } from "../web/src/activity-env.js";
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
const session = (id: string, title: string, icon?: string) => ({ id, title, kind: "space", project: true, ...(icon ? { icon } : {}) }) as WebSession;
const PAGE = session("page", "Launch party"), KITCHEN = session("k", "Kitchen remodel", "wrench");
type Left = Partial<HistoryMessage> & { fromProject?: { title: string; sessionId: string } };
async function shown(message: HistoryMessage, sessions: WebSession[] = [PAGE, KITCHEN]): Promise<HTMLElement> {
  const [entry] = parseHistory([message]);
  await act(async () => { root.render(<ActivityEnvProvider value={{ sessions, sessionId: "page" }}><RecordedMessage message={message} parsed={entry!.parsed} reactions={[]} pilled={false} showTime showChannel flash={false} confirming={false}
    receipts={false} agent="Tomo" group={false} writable live sessionId="space:1" actions={actions} /></ActivityEnvProvider>); });
  return host;
}
const record = (over: Left = {}): HistoryMessage => ({ id: "m1", role: "assistant", content: LONG, timestamp: 60_000, channel: "app", ...over });

const ends = () => ["from", "to"].map((end) => host.querySelector(`[data-slot="letter-${end}"]`)?.textContent);

it("says who wrote it and to whom, cut to its first lines until asked for whole", async () => {
  const row = (await shown(record({ fromMain: true }))).querySelector<HTMLElement>('[data-slot="letter"]')!;
  // Named in text a screen reader reads, not as the agent's message.
  expect(ends()).toEqual(["Main conversation", "Launch party"]);
  expect(row.querySelector(".sr-only")!.textContent).toBe("to");
  expect(row.querySelector("time")!.getAttribute("datetime")).toBe("1970-01-01T00:01:00.000Z");
  expect(row.textContent).not.toContain("Tomo");
  const text = row.querySelector<HTMLElement>('[data-slot="letter-text"]')!;
  expect(text.textContent).toBe(LONG);
  expect(text.className).toMatch(/\bline-clamp-3\b/);
  expect(text.className).not.toMatch(/\btext-muted-foreground\b/);
  // No frame, no bar, no reply or reaction of its own.
  expect(row.innerHTML).not.toMatch(/\bborder(-[a-z]+)?\b/);
  expect(row.querySelectorAll("button")).toHaveLength(1);
  const more = row.querySelector("button")!;
  expect([more.textContent, more.getAttribute("aria-expanded")]).toEqual(["Show all", "false"]);
  await act(async () => { more.click(); });
  expect(text.className).not.toMatch(/line-clamp/);
  expect([more.textContent, more.getAttribute("aria-expanded")]).toEqual(["Show less", "true"]);
  await i18n.changeLanguage("zh-Hans");
  await shown(record({ fromMain: true, id: "m2" }));
  expect(ends()).toEqual(["主会话", "Launch party"]);
});

it("names another project by its name and icon now, and by the title the message carries once it is not listed", async () => {
  const left = record({ fromProject: { title: "Kitchen", sessionId: "k" } });
  await shown(left);
  expect(ends()).toEqual(["Kitchen remodel", "Launch party"]);
  expect(host.querySelector('[data-slot="letter"] .lucide-wrench')).not.toBeNull();
  await shown(left, [PAGE]);
  expect(ends()).toEqual(["Kitchen", "Launch party"]);
  expect(host.querySelector('[data-slot="letter"] .lucide-shapes')).not.toBeNull();
});

it("is told by the record's mark alone: the same words without it are the agent's message, and a short one has nothing to open", async () => {
  expect((await shown(record())).querySelector('[data-slot="letter"]')).toBeNull();
  expect(host.querySelector(".markdown")!.textContent).toContain("Compare the three venues");
  const row = (await shown(record({ fromMain: true, content: "Book the hall." }))).querySelector('[data-slot="letter"]')!;
  expect(row.querySelector("button")).toBeNull();
});

it("renders the markdown the main conversation wrote, in the letter's own size, and no raw HTML", async () => {
  const content = "Merge `release/2.1` **after** the tests pass:\n- tag it\n- tell the owner\n<img src=x onerror=alert(1)>";
  const text = (await shown(record({ fromMain: true, content }))).querySelector<HTMLElement>('[data-slot="letter-text"]')!;
  expect(text.querySelector("code")!.textContent).toBe("release/2.1");
  expect(text.querySelector("strong")!.textContent).toBe("after");
  expect([...text.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["tag it", "tell the owner"]);
  expect(text.textContent).not.toMatch(/[`*]/);
  expect(text.querySelector("img")).toBeNull();
  expect(text.className).toMatch(/\bletter-text\b/);
});

it("shows a message that is HTML alone as it was written, never an empty letter", async () => {
  const text = () => host.querySelector('[data-slot="letter-text"]')!;
  await shown(record({ fromMain: true, content: "<b></b>\n<!-- later -->" }));
  expect(text().textContent).toBe("<b></b>\n<!-- later -->");
  expect(text().querySelector("b")).toBeNull();
  await shown(record({ fromMain: true, content: "**Kitchens** only" }));
  expect(text().innerHTML).toBe("<p><strong>Kitchens</strong> only</p>");
});
