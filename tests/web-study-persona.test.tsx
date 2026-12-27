// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebMemoryOverview, WebPersonaFile, WebPersonaList } from "../src/web/protocol.js";

const answers = new Map<string, unknown>();
/** Writes the page made: [path, method, body]; each answers with the next of `replies` (an Error is thrown). */
const mutated: Array<[string, string, unknown]> = [];
const replies: unknown[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => answers.has(path) ? Promise.resolve(answers.get(path)) : Promise.reject(new Error(`no answer for ${path}`)),
  mutate: (path: string, method: string, body: unknown) => {
    mutated.push([path, method, body]);
    const reply = replies.shift();
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  },
}));
const { Memory, placeHash, placeOf } = await import("../web/src/study-memory.js");
const { ApiError } = await import("../web/src/api.js");
const { i18n } = await import("../web/src/i18n/index.js");

/** The Memory page's Core self section: the persona files listed at the top, opened, edited whole and saved. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  answers.clear(); mutated.length = 0; replies.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const overview: WebMemoryOverview = { you: {}, people: [], groups: [], topics: [], folders: [], journals: [], other: { files: 0, folders: [], archived: 0 }, truncated: false, missing: false };
const list = (soul: Partial<WebPersonaFile> = {}): WebPersonaList => ({ files: [
  { name: "SOUL.md", content: "# Soul\nCurious and kind.", rev: "1".repeat(16), modifiedAt: 1, ...soul },
  { name: "AGENT.md", content: "Work carefully.", rev: "2".repeat(16), modifiedAt: 1 },
  { name: "IDENTITY.md", content: "Name: Tomo", rev: "3".repeat(16), modifiedAt: 1 },
  { name: "CONTINUITY.md", missing: true },
] });
const owner = { live: true, bootstrap: { ownerId: "o".repeat(43), epoch: "e", csrfToken: "c" }, refresh: async () => ({}) } as never;
async function show(focus: string | null, mutator = owner) {
  answers.set("/memory/overview", overview);
  await act(async () => root.render(createElement(Memory, { reload: 0, focus, mutator })));
}
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
function type(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the section", () => {
  it("leads the page with the four persona files", async () => {
    answers.set("/persona", list());
    await show(null);
    const section = host.querySelector('[data-memory-section="self"]')!;
    expect(section).not.toBeNull();
    expect(host.querySelector("[data-memory-section]")).toBe(section);
    expect([...section.querySelectorAll("[data-memory-self-file]")].map((c) => c.getAttribute("data-memory-self-file"))).toEqual(["SOUL.md", "AGENT.md", "IDENTITY.md", "CONTINUITY.md"]);
    // A row says what the file is, then how long it is, or why it has no text.
    const row = (name: string) => section.querySelector(`[data-memory-self-file="${name}"]`)!;
    expect(row("SOUL.md").tagName).toBe("BUTTON");
    // What the file is leads; its name follows as the caption.
    expect(row("SOUL.md").textContent).toMatch(/^Tomo's personality and valuesSOUL\.md/);
    expect(row("SOUL.md").textContent).toContain("2 lines");
    expect(row("AGENT.md").textContent).toContain("1 line");
    expect(row("CONTINUITY.md").textContent).toContain("Not created yet");
    expect(row("CONTINUITY.md").textContent).not.toContain("line");
  });

  it("is left out when the daemon has no persona route", async () => {
    await show(null);
    expect(host.querySelector('[data-memory-section="self"]')).toBeNull();
  });

  it("opens a file at a place of its own, and only for the four names", () => {
    expect(placeHash({ kind: "self", name: "AGENT.md" })).toBe("#study/memory/~self~AGENT.md");
    expect(placeOf("~self~AGENT.md")).toEqual({ kind: "self", name: "AGENT.md" });
    expect(placeOf("~self~MEMORY.md")).toEqual({ kind: "file", path: "~self~MEMORY.md" });
  });
});

describe("editing", () => {
  it("saves the whole file with the version it started from, behind the reload note", async () => {
    answers.set("/persona", list());
    await show("~self~SOUL.md");
    expect(host.querySelector("[data-memory-self-view]")!.textContent).toContain("Curious and kind.");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-memory-self-edit]")!.click(); });
    expect(host.querySelector("[data-memory-self-note]")!.textContent).toContain("up to 2 hours");
    const box = host.querySelector("textarea")!;
    expect(box.value).toBe("# Soul\nCurious and kind.");
    await act(async () => { type(box, "# Soul\nCurious, kind and brief."); });
    replies.push({ name: "SOUL.md", content: "# Soul\nCurious, kind and brief.", rev: "9".repeat(16), modifiedAt: 2 });
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-memory-self-save]")!.click(); });
    expect(mutated).toEqual([["/persona/SOUL.md", "PUT", { content: "# Soul\nCurious, kind and brief.", rev: "1".repeat(16), confirm: true }]]);
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.querySelector("[data-memory-self-view]")!.textContent).toContain("Curious, kind and brief.");
    expect(host.textContent).toContain("Saved");
  });

  it("keeps the draft when the file changed meanwhile, and says so", async () => {
    answers.set("/persona", list());
    await show("~self~SOUL.md");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-memory-self-edit]")!.click(); });
    await act(async () => { type(host.querySelector("textarea")!, "my draft"); });
    replies.push(new ApiError(409, "persona_changed"));
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-memory-self-save]")!.click(); });
    expect(host.querySelector("[data-memory-self-error]")!.getAttribute("data-memory-self-error")).toBe("persona_changed");
    expect(host.querySelector("textarea")!.value).toBe("my draft");
    expect(button("Load the latest version")).toBeDefined();
  });

  it("creates a missing file from an empty box, and says CONTINUITY.md does not reload conversations", async () => {
    answers.set("/persona", list());
    await show("~self~CONTINUITY.md");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-memory-self-edit]")!.click(); });
    expect(host.querySelector("[data-memory-self-note]")!.textContent).toContain("next free-time run");
    await act(async () => { type(host.querySelector("textarea")!, "Read something."); });
    replies.push({ name: "CONTINUITY.md", content: "Read something.", rev: "4".repeat(16), modifiedAt: 2 });
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-memory-self-save]")!.click(); });
    expect(mutated[0]).toEqual(["/persona/CONTINUITY.md", "PUT", { content: "Read something.", rev: null, confirm: true }]);
  });

  it("cannot be started without the owner's page, nor on a file it cannot read", async () => {
    answers.set("/persona", list({ content: undefined, rev: undefined, unreadable: true }));
    await show("~self~AGENT.md", { live: true, bootstrap: { epoch: "e", csrfToken: "c" }, refresh: async () => ({}) } as never);
    expect(host.querySelector<HTMLButtonElement>("[data-memory-self-edit]")!.disabled).toBe(true);
    await show("~self~SOUL.md");
    expect(host.querySelector("[data-memory-self-edit]")).toBeNull();
    expect(host.textContent).toContain("Can't be opened here");
  });
});
