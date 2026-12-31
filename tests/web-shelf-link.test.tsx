// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebShelf, WebShelfItem } from "../src/web/protocol.js";
import { MessageBody } from "../web/src/message-body.js";
import { Text } from "../web/src/markdown.js";
import { LinkedFileViewer, LinkedProject, shelfLinkItem, shelfLinkTargets, ShelfLinksInline } from "../web/src/shelf-link.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (name: string, kind: WebShelfItem["kind"], folder?: string): WebShelfItem =>
  ({ name, kind, title: name, size: 10, updatedAt: 1, ...(folder ? { folder } : {}) });
const LISTING: WebShelf = {
  items: [item("notes.md", "markdown"), item("deck.html", "page"), item("album-compare.png", "image"),
    item("海边 旅行 清单.html", "page"), item("方案 (1).pdf", "pdf")],
  folders: [{ name: "年会MV", count: 1, updatedAt: 1, items: [item("年会MV_分镜方案.md", "markdown", "年会MV")] }],
};

describe("shelf:// targets", () => {
  it("reads a top file, a file in a folder, and a percent-encoded name", () => {
    expect(shelfLinkTargets("shelf://notes.md")).toEqual([{ name: "notes.md" }]);
    expect(shelfLinkTargets("shelf://年会MV/年会MV_分镜方案.pdf")).toEqual([{ folder: "年会MV", name: "年会MV_分镜方案.pdf" }]);
    expect(shelfLinkTargets("shelf://My%20Plan.pdf")).toEqual([{ name: "My%20Plan.pdf" }, { name: "My Plan.pdf" }]);
  });
  it("means nothing for a path that leaves the Shelf or goes deeper than a folder", () => {
    for (const href of ["shelf://../secret.md", "shelf:///etc/passwd", "shelf://a/../../b", "shelf://a/b/c", "shelf://.env", "shelf://a\\b",
      "shelf://%2e%2e/%2e%2e/etc/passwd", "shelf://", "shelf://a/", "shelf://%2Fetc%2Fpasswd", "file:///etc/passwd", "https://example.com/a.pdf"]) {
      expect(shelfLinkTargets(href).filter((t) => t.name.includes("/") || t.name.startsWith(".") || t.folder?.startsWith("."))).toEqual([]);
    }
    expect(shelfLinkTargets("shelf://../secret.md")).toEqual([]);
    expect(shelfLinkTargets("shelf:///etc/passwd")).toEqual([]);
    expect(shelfLinkTargets("shelf://a/b/c")).toEqual([]);
    expect(shelfLinkTargets("shelf://%2e%2e/%2e%2e/etc/passwd")).toEqual([]);
    expect(shelfLinkTargets("https://example.com/a.pdf")).toEqual([]);
  });
  it("finds only what the listing holds; a cut listing is not proof a file is gone", () => {
    expect(shelfLinkItem(LISTING, shelfLinkTargets("shelf://年会MV/年会MV_分镜方案.md"))).toMatchObject({ name: "年会MV_分镜方案.md", folder: "年会MV" });
    expect(shelfLinkItem(LISTING, shelfLinkTargets("shelf://gone.md"))).toBe("missing");
    expect(shelfLinkItem(LISTING, shelfLinkTargets("shelf://年会MV/notes.md"))).toBe("missing");
    expect(shelfLinkItem({ ...LISTING, truncated: true }, shelfLinkTargets("shelf://gone.md"))).toBe("unknown");
  });
});

let root: Root;
let host: HTMLElement;
let fetched: string[];
let listing: WebShelf;
let projectListing: WebShelf;
let clock = Date.UTC(2026, 11, 1);
beforeEach(() => {
  // Each test starts past the shared listing's freshness.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock += 3_600_000);
  fetched = [];
  listing = LISTING;
  projectListing = { items: [item("draft.md", "markdown"), item("方案 (1).md", "markdown")], folders: [{ name: "out", count: 1, updatedAt: 1, items: [item("chart.html", "page", "out")] }] };
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    if (url === "/api/v1/shelf") return Response.json(listing);
    if (url === "/api/v1/spaces/p1/files") return Response.json(projectListing);
    if (url === "/api/v1/spaces/deleted/files") return Response.json({ error: "project_files_not_found" }, { status: 404 });
    if (url.startsWith("/api/v1/spaces/p1/files/file?name=")) return new Response("# Draft");
    if (url.startsWith("/api/v1/shelf/file?name=")) return new Response("# Plan");
    return new Response(null, { status: 404 });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const render = (node: ReactNode, conversation = "s1") => root.render(createElement(LinkedFileViewer, { conversation, children: node }));
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5)); });
const show = async (body: string) => { await act(async () => render(createElement(MessageBody, { body, sessionId: "s1" }))); await settle(); };
const card = () => host.querySelector<HTMLElement>("[data-shelf-link]");
const preview = () => document.querySelector<HTMLElement>("[data-file-preview]");

describe("a shelf:// link in a message", () => {
  it("is a card with the file's name and type that previews the file in place through the Shelf's file route", async () => {
    await show("The plan: [分镜方案](shelf://年会MV/年会MV_分镜方案.md) is ready.");
    expect(card()?.dataset.shelfLink).toBe("found");
    expect(card()?.textContent).toContain("分镜方案");
    expect(card()?.textContent).toContain("MD · 年会MV_分镜方案.md");
    expect(host.querySelector("a")).toBeNull();
    await act(async () => card()!.querySelector("button")!.click());
    await settle();
    expect(preview()?.querySelector("[data-preview-markdown] h1")?.textContent).toBe("Plan");
    expect(fetched).toContain(`/api/v1/shelf/file?name=${encodeURIComponent("年会MV/年会MV_分镜方案.md")}`);
    expect(window.location.hash).not.toContain("shelf");
  });
  it("a Shelf page opens in the Shelf's sandboxed iframe, never with the app's origin", async () => {
    await show("[Deck](shelf://deck.html)");
    await act(async () => card()!.querySelector("button")!.click());
    await settle();
    const frame = preview()!.querySelector<HTMLIFrameElement>("iframe[data-preview-page]")!;
    expect(frame.getAttribute("src")).toBe("/api/v1/shelf/file?name=deck.html");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms allow-modals");
  });
  it("a file the Shelf does not list says it is not found and opens nothing", async () => {
    await show("[Old plan](shelf://gone.md)");
    expect(card()?.dataset.shelfLink).toBe("missing");
    expect(card()?.textContent).toContain("Not on the Shelf");
    expect(card()?.querySelector("button")).toBeNull();
    expect(fetched.filter((url) => url !== "/api/v1/shelf")).toEqual([]);
  });
  it("a file moved after the card appeared says so on click instead of opening an empty preview", async () => {
    await show("[Notes](shelf://notes.md)");
    expect(card()?.dataset.shelfLink).toBe("found");
    listing = { items: [], folders: [] };
    await act(async () => card()!.querySelector("button")!.click());
    await settle();
    expect(card()?.dataset.shelfLink).toBe("missing");
    expect(preview()).toBeNull();
    expect(fetched.some((url) => url.startsWith("/api/v1/shelf/file"))).toBe(false);
  });
  it("a path out of the Shelf is not found and asks the server for nothing", async () => {
    await show("[secret](shelf://../memory/MEMORY.md) and [root](shelf:///etc/passwd)");
    const cards = host.querySelectorAll<HTMLElement>("[data-shelf-link]");
    expect([...cards].map((c) => c.dataset.shelfLink)).toEqual(["missing", "missing"]);
    expect(fetched).toEqual([]);
  });
  it.each([
    ["spaces", "海边 旅行 清单.html"],
    ["spaces and parentheses", "方案 (1).pdf"],
  ])("a path written as the file is named, with %s, is the same card", async (_what, name) => {
    await show(`看这个：[**旅行**清单](shelf://${name})（两版）`);
    expect(card()?.dataset.shelfLink).toBe("found");
    expect(card()?.textContent).toContain("旅行清单");
    expect(card()?.textContent).toContain(name);
    expect(host.textContent).not.toContain("shelf://");
    expect(host.textContent).toMatch(/^看这个：.*（两版）$/);
  });
  it("while it streams in, it is the text so far and then the card, never a link to part of the path", async () => {
    const link = "[Plan](shelf://方案 (1).pdf)";
    for (let end = "[Plan](".length; end < link.length; end++) {
      await act(async () => render(createElement(MessageBody, { body: link.slice(0, end), sessionId: "s1" })));
      expect(host.querySelector("[data-shelf-link], a, em, strong")).toBeNull();
      expect(host.textContent).toBe(link.slice(0, end).trimEnd());
    }
    await show(link);
    expect(card()?.dataset.shelfLink).toBe("found");
  });
  it("a path with spaces out of the Shelf is not found and asks the server for nothing", async () => {
    await show("[a](shelf://../my notes.md) [b](shelf:///etc/my notes.md) [c](shelf://a b/c d/e f.md) [d](shelf://%2e%2e/%2e%2e/my notes.md)");
    const cards = host.querySelectorAll<HTMLElement>("[data-shelf-link]");
    expect([...cards].map((c) => c.dataset.shelfLink)).toEqual(["missing", "missing", "missing", "missing"]);
    expect(fetched).toEqual([]);
  });
  it("an image written to a Shelf path with a space stays as written: only a link is a Shelf link", async () => {
    await show("![照片](shelf://海边 旅行 清单.html) and [here](shelf://海边 旅行 清单.html)");
    expect(host.textContent).toContain("![照片](shelf://海边 旅行 清单.html)");
    expect(host.textContent).not.toContain("[here](");
  });

  it("in code it stays as written, and a space still ends any other address", async () => {
    await show("`[a](shelf://方案 (1).pdf)`\n\n```\n[b](shelf://方案 (1).pdf)\n```\n\n[c](https://example.com/a b.pdf) [d](file:///a b.pdf)");
    expect(card()).toBeNull();
    expect([...host.querySelectorAll("code")].map((c) => c.textContent?.trim())).toEqual(["[a](shelf://方案 (1).pdf)", "[b](shelf://方案 (1).pdf)"]);
    expect(host.textContent).toContain("[c](https://example.com/a b.pdf) [d](file:///a b.pdf)");
  });
  it("only shelf:// is a Shelf link: a path in the text or another scheme stays as it was", async () => {
    await show("It is in shelf/notes.md or notes.md, [here](file:///notes.md), [site](https://example.com/notes.md)");
    expect(card()).toBeNull();
    expect(host.querySelector("a")?.getAttribute("href")).toBe("https://example.com/notes.md");
    expect(fetched).toEqual([]);
  });
});

describe("a shelf:// link where links are inline (an opened task)", () => {
  const showInline = async (body: string) => {
    await act(async () => render(createElement(ShelfLinksInline, { value: true }, createElement(Text, { children: body }))));
    await settle();
  };
  it("is one button in the sentence, without a type line or a download button, and opens the same preview", async () => {
    await showInline("See [notes.md](shelf://notes.md), then reply.");
    expect(card()?.tagName).toBe("BUTTON");
    expect(card()?.getAttribute("aria-label")).toBe("Open notes.md from the Shelf");
    expect(host.querySelectorAll("button")).toHaveLength(1);
    expect(host.textContent).toBe("See notes.md, then reply.");
    await act(async () => card()!.click());
    await settle();
    expect(preview()?.querySelector("[data-preview-markdown] h1")?.textContent).toBe("Plan");
  });
  it("a picture is downloaded from its viewer, which the chat's card leaves to its own button", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const download = () => document.querySelector('[data-lightbox] [aria-label="Download album-compare.png"]');
    await showInline("[Side by side](shelf://album-compare.png)");
    await act(async () => card()!.click());
    await settle();
    expect(document.querySelector("[data-lightbox]")).not.toBeNull();
    expect(download()).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await show("[Side by side](shelf://album-compare.png)");
    await act(async () => card()!.querySelector("button")!.click());
    await settle();
    expect(document.querySelector("[data-lightbox]")).not.toBeNull();
    expect(download()).toBeNull();
  });
  it("a file the Shelf does not list says so and is no button", async () => {
    await showInline("[Old plan](shelf://gone.md)");
    expect(card()?.dataset.shelfLink).toBe("missing");
    expect(card()?.textContent).toContain("Not on the Shelf");
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("a project:// link", () => {
  const showIn = async (project: string | undefined, body: string, inline = false) => {
    await act(async () => render(createElement(LinkedProject, { value: project }, createElement(ShelfLinksInline, { value: inline }, createElement(MessageBody, { body, sessionId: "s1" })))));
    await settle();
  };
  it("on its project's page opens that project's file in place, from its folder and never the Shelf", async () => {
    await showIn("p1", "Look: [the draft](project://draft.md), [chart](project://out/chart.html), [plan](project://方案 (1).md)");
    const cards = [...host.querySelectorAll<HTMLElement>("[data-shelf-link]")];
    expect(cards.map((c) => c.dataset.shelfLink)).toEqual(["found", "found", "found"]);
    const open = host.querySelector<HTMLButtonElement>('[aria-label="Open the draft"]')!;
    await act(async () => open.click());
    await settle();
    expect(preview()?.querySelector("[data-preview-markdown] h1")?.textContent).toBe("Draft");
    expect(fetched).toContain("/api/v1/spaces/p1/files/file?name=draft.md");
    expect(fetched.filter((url) => url.startsWith("/api/v1/shelf"))).toEqual([]);
  });
  it("anywhere else is its words, and nothing is asked of the server", async () => {
    await showIn(undefined, "Look: [the **draft**](project://draft.md) and [](project://out/chart.html).");
    expect(host.textContent).toBe("Look: the draft and chart.html.");
    expect(host.querySelector("[data-shelf-link], a, button")).toBeNull();
    expect(fetched).toEqual([]);
  });
  it("a file gone, a path out of the folder, or a deleted project's is not found, in words", async () => {
    await showIn("p1", "[old](project://gone.md) [up](project://../c2/draft.md) [deep](project://project-files/c1/draft.md)");
    expect([...host.querySelectorAll<HTMLElement>("[data-shelf-link]")].map((c) => c.dataset.shelfLink)).toEqual(["missing", "missing", "missing"]);
    expect(host.textContent).toContain("File not found");
    expect(host.querySelector("button")).toBeNull();
    await showIn("deleted", "[old](project://draft.md)");
    expect(card()?.dataset.shelfLink).toBe("missing");
  });
  it("a file written since the listing was last read is found", async () => {
    await showIn("p1", "[a](project://draft.md)");
    projectListing = { ...projectListing, items: [...projectListing.items, item("new.md", "markdown")] };
    vi.setSystemTime(clock += 5);
    await showIn("p1", "[a](project://draft.md), then [b](project://new.md)");
    expect([...host.querySelectorAll<HTMLElement>("[data-shelf-link]")].map((c) => c.dataset.shelfLink)).toEqual(["found", "found"]);
  });
  it("is a chip where links are inline, as a Shelf link is", async () => {
    await showIn("p1", "See [the draft](project://draft.md).", true);
    expect(card()?.tagName).toBe("BUTTON");
    expect(card()?.getAttribute("aria-label")).toBe("Open the draft");
  });
  it("in plain text or code is left as written", async () => {
    await showIn("p1", "project://draft.md and project-files/c1/draft.md and `[x](project://draft.md)`");
    expect(card()).toBeNull();
    expect(host.textContent).toContain("project://draft.md and project-files/c1/draft.md and [x](project://draft.md)");
  });
});

describe("an open file, when what is under it changes", () => {
  const message = (key: string, body: string) => createElement("div", { key, id: "conversation", tabIndex: -1 }, createElement(MessageBody, { body, sessionId: "s1" }));
  const draw = async (node: ReactNode, conversation?: string) => { await act(async () => render(node, conversation)); await settle(); };
  const button = () => host.querySelector<HTMLButtonElement>('[aria-label="Open Notes from the Shelf"]')!;
  const isOpen = () => preview()?.dataset.state === "open";
  const openNotes = async () => {
    await draw(message("live", "[Notes](shelf://notes.md)"));
    button().focus();
    await act(async () => button().click());
    await settle();
    expect(isOpen()).toBe(true);
  };
  const escape = async () => { await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); }); await settle(); };
  it("stays when the reply is drawn anew, and closing it gives focus to the same link there", async () => {
    await openNotes();
    const before = button();
    await draw(message("recorded", "[Notes](shelf://notes.md)"));
    expect(button()).not.toBe(before);
    expect(isOpen()).toBe(true);
    await escape();
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(button());
  });
  it("opens when the reply is drawn anew between the click and the answer", async () => {
    await draw(message("live", "[Notes](shelf://notes.md)"));
    await act(async () => { button().click(); render(message("recorded", "[Notes](shelf://notes.md)")); });
    await settle();
    expect(isOpen()).toBe(true);
  });
  it("closes with its conversation, and focus goes to the one now shown", async () => {
    await openNotes();
    await draw(message("other", "Hello."), "s2");
    expect(isOpen()).toBe(false);
    expect((document.activeElement as HTMLElement).id).toBe("conversation");
  });
});
