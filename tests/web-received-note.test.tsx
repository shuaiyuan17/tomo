// @vitest-environment happy-dom
/**
 * What the main conversation or another project left a project, on the project's page: the row of a note sent,
 * its arrow turned round, drawn by the record's mark (never by its words). It opens to the whole of the note.
 * It is no message of the coordinator's and takes no reply or reaction.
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
  // No layout here: the column cuts the words of a row once they are longer than this.
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) { return (this.textContent ?? "").length > 60 ? 80 : 0; });
  await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); await i18n.changeLanguage("en"); });

const actions: RowActions = { startReply() {}, react() {}, resend() {}, dismiss() {}, confirmDismiss() {}, showMessage() {}, choose: async () => {} };
const LONG = ["Compare the three venues and say which is cheapest.", "Count the deposit, the cleaning fee and the parking.", "Leave out the one by the river.", "Say what you could not find out."].join("\n");
const session = (id: string, title: string, icon?: string) => ({ id, title, kind: "space", project: true, ...(icon ? { icon } : {}) }) as WebSession;
const PAGE = session("page", "Launch party"), KITCHEN = session("k", "Kitchen remodel", "wrench");
async function shown(message: HistoryMessage, sessions: WebSession[] = [PAGE, KITCHEN]): Promise<HTMLElement> {
  const [entry] = parseHistory([message]);
  await act(async () => { root.render(<ActivityEnvProvider value={{ sessions, sessionId: "page" }}><RecordedMessage message={message} parsed={entry!.parsed} reactions={[]} pilled={false} showTime showChannel flash={false} confirming={false}
    receipts={false} agent="Tomo" group={false} writable live sessionId="space:1" actions={actions} /></ActivityEnvProvider>); });
  return host;
}
const record = (over: Partial<HistoryMessage> = {}): HistoryMessage => ({ id: "m1", role: "assistant", content: LONG, timestamp: 60_000, channel: "app", ...over });

const at = <E extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<E>(selector);
/** The name as it is on screen, and what a screen reader has before it. */
const named = () => { const name = at('[data-slot="left-name"]')!.cloneNode(true) as Element, said = name.querySelector(".sr-only")!; said.remove(); return [said.textContent!.trim(), name.textContent]; };

it("is a row: an arrow this way and who it is from, the words on one line, and the whole of it once opened", async () => {
  await shown(record({ fromMain: true }));
  const row = at("button")!;
  expect(named()).toEqual(["Note from", "Main conversation"]);
  expect(host.querySelectorAll("svg")).toHaveLength(1);
  expect(at(".lucide-corner-down-left")).not.toBeNull();
  expect(at('[data-slot="left-words"]')!.textContent).toBe(LONG.replaceAll("\n", " "));
  expect(at('[data-slot="left-words"]')!.className).toMatch(/\btruncate\b/);
  expect(host.textContent).not.toContain("Tomo");
  // No reply or reaction of its own, and it is no call: no raw data either.
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(row.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { row.click(); });
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(at('[data-slot="left-words"]')).toBeNull();
  expect(at('[data-slot="left-text"]')!.textContent).toBe(LONG);
  expect(host.querySelectorAll("button")).toHaveLength(1);
  await act(async () => { await i18n.changeLanguage("zh-Hans"); });
  await shown(record({ fromMain: true, id: "m2" }));
  expect(named()).toEqual(["来自", "主会话"]);
});

it("names another project by its name now, by the title the message carries once it is not listed, and else as a project", async () => {
  const left = record({ fromProject: { title: "Kitchen", sessionId: "k" } });
  await shown(left);
  expect(named()).toEqual(["Note from", "Kitchen remodel"]);
  await shown(left, [PAGE]);
  expect(named()).toEqual(["Note from", "Kitchen"]);
  await shown(record({ fromProject: { title: "", sessionId: "k" } }), [PAGE]);
  expect(named()).toEqual(["Note from", "A project"]);
});

it("is told by the record's mark alone: the same words without it are the agent's message, and a short one has nothing to open", async () => {
  await shown(record());
  expect(at("[data-left]")).toBeNull();
  expect(at(".markdown")!.textContent).toContain("Compare the three venues");
  await shown(record({ fromMain: true, content: "Book the hall." }));
  expect(at('[data-left="note"]')!.textContent).toContain("Book the hall.");
  expect(at("button")).toBeNull();
});

const opened = async (content: string) => { await shown(record({ fromMain: true, content })); if (!at('[data-slot="left-text"]')) await act(async () => { at("button")!.click(); }); return at('[data-slot="left-text"]')!; };
it("opened, renders the markdown the main conversation wrote, and no raw HTML", async () => {
  const text = await opened("Merge `release/2.1` **after** the tests pass:\n- tag it\n- tell the owner of the [list](https://example.com/list)\n<img src=x onerror=alert(1)>");
  expect(text.querySelector("code")!.textContent).toBe("release/2.1");
  expect(text.querySelector("strong")!.textContent).toBe("after");
  expect(text.querySelectorAll("li")).toHaveLength(2);
  expect(text.querySelector("a")!.getAttribute("href")).toBe("https://example.com/list");
  expect(text.textContent).not.toMatch(/[`*]/);
  expect(text.querySelector("img")).toBeNull();
});

it("shows a message that is HTML alone as it was written, never an empty row", async () => {
  const html = `<b></b>\n<!-- ${"later ".repeat(20)}-->`;
  const text = await opened(html);
  expect(text.textContent).toBe(html);
  expect(text.querySelector("b")).toBeNull();
});

it("a short table or code opens though its one line fits: run together it cannot be read", async () => {
  await shown(record({ fromMain: true, content: "Book the hall.\n", id: "m3" }));
  expect(at("button")).toBeNull();
  expect((await opened("| A | B |\n| - | - |\n| 1 | 2 |")).querySelectorAll("td")).toHaveLength(2);
  expect((await opened("```\na\nb\n```")).textContent).toContain("a\nb");
});
