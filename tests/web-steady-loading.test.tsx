// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

/** Each read waits until the test answers it. */
const calls: { path: string; resolve: (value: unknown) => void }[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => new Promise((resolve) => { calls.push({ path, resolve }); }),
}));
const { MessageBody } = await import("../web/src/message-body.js");
const { SubsessionView } = await import("../web/src/subsession-view.js");
const { Study } = await import("../web/src/study.js");
const { i18n } = await import("../web/src/i18n/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("a picture in the chat while it loads", () => {
  it("holds a box of its own, then fades in over it once it has arrived", async () => {
    await act(async () => root.render(createElement(MessageBody, { body: `MEDIA:web:${"1".repeat(32)}`, sessionId: "s1" })));
    const button = host.querySelector<HTMLButtonElement>("button[aria-label='Open image']")!;
    const img = button.querySelector("img")!;
    expect(button.className).toContain("min-h-32");
    expect(img.classList.contains("opacity-0")).toBe(true);
    expect(img.className).toContain("transition-opacity");
    await act(async () => { img.dispatchEvent(new Event("load")); });
    expect(button.dataset.loaded).toBe("true");
    expect(button.className).not.toContain("min-h-32");
    expect(img.classList.contains("opacity-0")).toBe(false);
  });
});

describe("a sub-session's composer", () => {
  it("measures its height again when its width changes (the text wraps differently)", async () => {
    const watched: { element: Element; callback: () => void }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: () => void) {}
      observe(element: Element) { watched.push({ element, callback: this.callback }); }
      disconnect() {}
    });
    await act(async () => root.render(createElement(SubsessionView, { revision: 1, onBack: () => {}, send: () => new Promise<never>(() => {}),
      summary: { id: "s3", title: "Read a README", status: "active", working: false, model: "m", createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true } })));
    const field = host.querySelector("textarea")!;
    const changed = watched.find((w) => w.element === field)?.callback;
    expect(changed).toBeDefined();
    let width = 300;
    Object.defineProperty(field, "clientWidth", { configurable: true, get: () => width });
    Object.defineProperty(field, "scrollHeight", { configurable: true, get: () => (width < 300 ? 60 : 40) });
    changed!();
    field.style.height = "40px";
    // Narrower: the same text takes another line.
    width = 200;
    changed!();
    expect(field.style.height).toBe("60px");
    // Its own height change (same width) is not measured again.
    field.style.height = "99px";
    changed!();
    expect(field.style.height).toBe("99px");
  });
});

describe("Memory, moving from one file to the next", () => {
  const answer = (pattern: RegExp, value: unknown) => act(async () => {
    const call = calls.find((c) => pattern.test(c.path) && !(c as { done?: boolean }).done)!;
    (call as { done?: boolean }).done = true;
    call.resolve(value);
  });
  const file = (path: string, content: string) => ({ path, content, modifiedAt: 1, hiddenLines: 0 });

  it("keeps the last file on the page, dimmed, until the next one arrives (not a skeleton between)", async () => {
    const overview = { you: {}, people: [], groups: [], topics: [{ path: "MEMORY.md", modifiedAt: 1 }, { path: "notes.md", modifiedAt: 1 }], folders: [], journals: [],
      other: { files: 0, folders: [], archived: 0 }, truncated: false, missing: false };
    const show = (focus: string) => act(async () => root.render(createElement(Study, { page: "memory", onPage: () => {}, reload: 0, mutator: {} as never, focus })));
    await show("MEMORY.md");
    await answer(/\/memory\/overview/, overview);
    await answer(/path=MEMORY\.md/, file("MEMORY.md", "The index"));
    const article = () => host.querySelector<HTMLElement>("article");
    expect(article()?.getAttribute("aria-label")).toBe("MEMORY.md");
    expect(article()?.getAttribute("aria-busy")).toBeNull();
    // A link to the next file (the side list and the activity cards open one by its hash).
    await show("notes.md");
    expect(article()?.getAttribute("aria-label")).toBe("MEMORY.md");
    expect(article()?.getAttribute("aria-busy")).toBe("true");
    expect(article()?.className).toContain("opacity-60");
    await answer(/path=notes\.md/, file("notes.md", "Some notes"));
    expect(article()?.getAttribute("aria-label")).toBe("notes.md");
    expect(article()?.getAttribute("aria-busy")).toBeNull();
    expect(article()?.textContent).toContain("Some notes");
  });
});
