// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FileCard, MessageBody, OwnFileCard, SentFileCard, useFileOpener } from "../web/src/message-body.js";
import { useQuietWhileHidden } from "../web/src/video-player.js";
import { PREVIEW_LIMIT } from "../web/src/attachments.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let fetched: Array<{ url: string; headers: Record<string, string> }>;
const serve = (body: BodyInit) => vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
  fetched.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
  return new Response(body);
});
beforeEach(() => {
  fetched = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (navigator as { pdfViewerEnabled?: boolean }).pdfViewerEnabled;
});
const render = (element: ReturnType<typeof createElement>) => act(async () => root.render(element));
const openFirst = () => act(async () => { host.querySelector<HTMLButtonElement>("[data-file-card] button")!.click(); await new Promise((r) => setTimeout(r, 20)); });
const dialog = () => document.querySelector<HTMLElement>("[data-file-preview]");

const MARKDOWN = "# Plan\n\n- **one**\n- two\n\n<script>window.hit = 1</script><img src=\"https://example.com/x.png\">\n\n![remote](https://example.com/y.png)\n\n[link](javascript:alert(1))";

describe("a file's card", () => {
  it("is one block of colour with no frame, whether or not it opens, like a link's", async () => {
    const card = () => host.querySelector("[data-file-card]")!.className.split(" ");
    await render(createElement(SentFileCard, { file: { id: "a".repeat(32), name: "plan.md", size: 4 }, sessionId: "s1" }));
    expect(card()).toContain("bg-block");
    expect(card()).not.toContain("border");
    await render(createElement(FileCard, { name: "plan.md", size: "4 B" }));
    expect(card()).toContain("bg-block");
    expect(card()).not.toContain("border");
  });
});

describe("a file in a message opens in the page", () => {
  it("Markdown is rendered (headings, lists) with no raw HTML, scripts, remote images or unsafe links", async () => {
    serve(MARKDOWN);
    await render(createElement(SentFileCard, { file: { id: "a".repeat(32), name: "plan.md", size: MARKDOWN.length }, sessionId: "s1" }));
    await openFirst();
    const shown = dialog()!.querySelector("[data-preview-markdown]")!;
    expect(shown.querySelector("h1")?.textContent).toBe("Plan");
    expect(shown.querySelectorAll("li")).toHaveLength(2);
    expect(shown.querySelector("strong")?.textContent).toBe("one");
    expect(shown.querySelector("script, img, iframe")).toBeNull();
    expect(shown.querySelector("a[href^='javascript']")).toBeNull();
    expect((window as { hit?: number }).hit).toBeUndefined();
    expect(fetched[0].url).toBe(`/api/v1/sessions/s1/outgoing/${"a".repeat(32)}`);
    expect(fetched[0].headers["x-tomo-request"]).toBe("1");
  });
  it("a press never scales what holds the open preview (a scaled ancestor would trap the fixed overlay)", async () => {
    serve(MARKDOWN);
    await render(createElement(SentFileCard, { file: { id: "a".repeat(32), name: "plan.md", size: MARKDOWN.length }, sessionId: "s1" }));
    expect(host.querySelector('[data-file-card] [data-press="card"]')).not.toBeNull();
    await openFirst();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.parentElement!.closest('[data-press="control"], [data-press="icon"], [data-press="card"]')).toBeNull();
  });
  it("other text is plain monospaced text, never markup", async () => {
    serve("{\"a\": \"<b>x</b>\"}");
    await render(createElement(SentFileCard, { file: { id: "b".repeat(32), name: "data.json", size: 18 }, sessionId: "s1" }));
    await openFirst();
    const pre = dialog()!.querySelector("pre[data-preview-text]")!;
    expect(pre.textContent).toBe("{\"a\": \"<b>x</b>\"}");
    expect(pre.querySelector("b")).toBeNull();
  });
  it("while it is read it says so; one that cannot be read says that", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    await render(createElement(SentFileCard, { file: { id: "d".repeat(32), name: "notes.txt", size: 5 }, sessionId: "s1" }));
    await openFirst();
    expect(dialog()!.querySelector("[data-preview-panel] > div:last-child")!.textContent).toBe("Loading…");
    act(() => root.unmount());
    root = createRoot(host);
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    await render(createElement(SentFileCard, { file: { id: "e".repeat(32), name: "notes.txt", size: 5 }, sessionId: "s1" }));
    await openFirst();
    expect(dialog()!.querySelector("[data-preview-panel] > div:last-child p")!.className).toContain("text-destructive");
  });
  it("a video plays in the preview, in a box that does not scroll; one the player gives up on has no preview", async () => {
    function Opener() {
      const file = useFileOpener("clip.mp4", "/file", undefined, undefined, "/video");
      return createElement("div", { "data-file-card": "" }, createElement("button", { type: "button", onClick: () => void file.open() }), file.overlay);
    }
    await render(createElement(Opener));
    await openFirst();
    const video = dialog()!.querySelector<HTMLVideoElement>("video[data-preview-video]")!;
    expect(video.getAttribute("src")).toBe("/video");
    expect(video.parentElement!.parentElement!.className).toContain("overflow-hidden");
    await act(async () => { video.dispatchEvent(new Event("error")); });
    expect(dialog()!.querySelector("[data-preview-none]")).not.toBeNull();
    expect(dialog()!.querySelector("[data-preview-none]")!.parentElement!.className).toContain("overflow-auto");
  });
  it("a long file shows its beginning and says it was cut", async () => {
    serve("x".repeat(PREVIEW_LIMIT + 10));
    await render(createElement(SentFileCard, { file: { id: "c".repeat(32), name: "big.log", size: PREVIEW_LIMIT + 10 }, sessionId: "s1" }));
    await openFirst();
    expect(dialog()!.querySelector("pre")!.textContent).toHaveLength(PREVIEW_LIMIT);
    expect(dialog()!.querySelector("[data-preview-truncated]")).not.toBeNull();
  });
  it("a file the owner sent opens by its marker's path through the session's file route", async () => {
    serve("# Notes");
    const path = "/w/memory/incoming-files/2026-11-15/101010_telegram_1_notes.md";
    await render(createElement(MessageBody, { body: `[Sent a file: notes.md (text/markdown, 7 B) saved to ${path}. Contents not attached to this message — open the path if you need them.] hi`, sessionId: "s1" }));
    await openFirst();
    expect(fetched[0].url).toBe(`/api/v1/sessions/s1/file?path=${encodeURIComponent(path)}`);
    expect(dialog()!.querySelector("h1")?.textContent).toBe("Notes");
  });
  it("a marker that names no path is a card that opens nothing", async () => {
    await render(createElement(MessageBody, { body: "[Sent a file: big.zip (application/zip, 40 MB) NOT saved — over the 32 MB limit. Nothing was stored, so there is no path to open.]", sessionId: "s1" }));
    expect(host.querySelector("[data-file-card]")).not.toBeNull();
    expect(host.querySelector("[data-file-card] button")).toBeNull();
  });
  /** A PDF route that says there is a PDF (204) or not (404); every other route serves `bytes`. */
  const servePdf = (status: 204 | 404 | 500, bytes = "%PDF-1.4") => vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    fetched.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return url.includes("/pdf?") ? new Response(status === 204 ? null : "{}", { status }) : new Response(bytes);
  });
  /** Where a PDF is not framed (pdf-frame.ts): a touch screen. */
  const touchScreen = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} }));
  it("a PDF opens in the page, in the browser's own viewer from the session's PDF route — never a new tab or a blob: URL", async () => {
    servePdf(204);
    const opened = vi.fn();
    vi.stubGlobal("open", opened);
    const blobs = vi.spyOn(URL, "createObjectURL");
    await render(createElement(SentFileCard, { file: { id: "d".repeat(32), name: "report.pdf", size: 8 }, sessionId: "s1" }));
    await openFirst();
    expect(opened).not.toHaveBeenCalled();
    expect(blobs).not.toHaveBeenCalled();
    // Asked first (a fetch with the API header: 204 or 404), then framed; the bytes are not read for it.
    expect(fetched).toEqual([{ url: `/api/v1/sessions/s1/pdf?sent=${"d".repeat(32)}`, headers: { "x-tomo-request": "1" } }]);
    const frame = dialog()!.querySelector<HTMLIFrameElement>("iframe[data-preview-pdf]")!;
    expect(frame.getAttribute("src")).toBe(`/api/v1/sessions/s1/pdf?sent=${"d".repeat(32)}`);
    expect(frame.hasAttribute("sandbox")).toBe(false);
    expect(frame.getAttribute("title")).toBe("report.pdf");
    // Download is in the preview too: the file's own route, saved under its name.
    const clicks: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicks.push(this.download); });
    blobs.mockReturnValue("blob:save");
    await act(async () => { dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Download report.pdf"]')!.click(); await new Promise((r) => setTimeout(r, 20)); });
    expect(clicks).toEqual(["report.pdf"]);
    expect(fetched.at(-1)!.url).toBe(`/api/v1/sessions/s1/outgoing/${"d".repeat(32)}`);
  });
  it("a PDF whose route has not answered yet says it is loading, with no frame", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    await render(createElement(SentFileCard, { file: { id: "d".repeat(32), name: "report.pdf", size: 8 }, sessionId: "s1" }));
    await openFirst();
    expect(dialog()!.querySelector("iframe")).toBeNull();
    expect(dialog()!.querySelector("[data-preview-panel] > div:last-child")!.textContent).toBe("Loading…");
  });
  it("in Safari the frame asks for the PDF unsandboxed (its viewer shows nothing sandboxed), as the Shelf's pane does", async () => {
    servePdf(204);
    vi.spyOn(navigator, "vendor", "get").mockReturnValue("Apple Computer, Inc.");
    await render(createElement(SentFileCard, { file: { id: "d".repeat(32), name: "report.pdf", size: 8 }, sessionId: "s1" }));
    await openFirst();
    expect(dialog()!.querySelector("iframe[data-preview-pdf]")!.getAttribute("src")).toBe(`/api/v1/sessions/s1/pdf?sent=${"d".repeat(32)}&viewer=webkit`);
  });
  it("a PDF the owner sent is framed by its marker's path", async () => {
    servePdf(204);
    const path = "/w/memory/incoming-files/2026-11-15/101010_telegram_1_report.pdf";
    await render(createElement(MessageBody, { body: `[Sent a file: report.pdf (application/pdf, 8 B) saved to ${path}. Contents not attached to this message — open the path if you need them.]`, sessionId: "s1" }));
    await openFirst();
    expect(dialog()!.querySelector("iframe[data-preview-pdf]")!.getAttribute("src")).toBe(`/api/v1/sessions/s1/pdf?path=${encodeURIComponent(path)}`);
  });
  it("a file named .pdf that is not one is never framed: the preview says so and offers the download", async () => {
    servePdf(404);
    await render(createElement(SentFileCard, { file: { id: "d".repeat(32), name: "fake.pdf", size: 8 }, sessionId: "s1" }));
    await openFirst();
    expect(dialog()!.querySelector("iframe")).toBeNull();
    expect(dialog()!.querySelector("[data-preview-none]")).not.toBeNull();
    expect(dialog()!.querySelector('button[aria-label="Download fake.pdf"]')).not.toBeNull();
  });
  it("on a touch screen a PDF is not framed (iPadOS draws only its first page): a new tab, as the Shelf's pane does", async () => {
    servePdf(204);
    touchScreen();
    const tab = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
    const opened = vi.fn(() => tab);
    vi.stubGlobal("open", opened);
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { blobs.push(blob as Blob); return "blob:pdf"; });
    await render(createElement(SentFileCard, { file: { id: "d".repeat(32), name: "report.pdf", size: 8 }, sessionId: "s1" }));
    await openFirst();
    expect(opened).toHaveBeenCalledWith("", "_blank");
    expect(tab.location.href).toBe("blob:pdf");
    expect(tab.opener).toBeNull();
    expect(blobs[0].type).toBe("application/pdf");
    expect(dialog()).toBeNull();
  });
  it("with the browser's PDF viewer off a PDF is not framed either", async () => {
    servePdf(204);
    Object.defineProperty(navigator, "pdfViewerEnabled", { value: false, configurable: true });
    const opened = vi.fn(() => ({ opener: {}, location: { href: "" }, close: vi.fn() }));
    vi.stubGlobal("open", opened);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pdf");
    await render(createElement(SentFileCard, { file: { id: "d".repeat(32), name: "report.pdf", size: 8 }, sessionId: "s1" }));
    await openFirst();
    expect(opened).toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });
  it("a PDF whose tab a pop-up blocker refused is downloaded, never opened over the chat", async () => {
    servePdf(204);
    touchScreen();
    vi.stubGlobal("open", vi.fn(() => null));
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const clicks: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pdf");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicks.push(this.download); });
    await render(createElement(SentFileCard, { file: { id: "f".repeat(32), name: "report.pdf", size: 8 }, sessionId: "s1" }));
    await openFirst();
    expect(clicks).toEqual(["report.pdf"]);
    expect(assign).not.toHaveBeenCalled();
  });
  it("any other file is downloaded", async () => {
    serve("PK");
    const clicks: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:zip");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicks.push(this.download); });
    await render(createElement(SentFileCard, { file: { id: "e".repeat(32), name: "bundle.zip", size: 2 }, sessionId: "s1" }));
    await openFirst();
    expect(clicks).toEqual(["bundle.zip"]);
    expect(dialog()).toBeNull();
  });
  /** Boxes the page watches, to say one has come near the view. */
  const watchBoxes = () => {
    const seen: Array<() => void> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private readonly tell: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe() { seen.push(() => this.tell([{ isIntersecting: true }])); }
      disconnect() {}
    });
    return () => act(async () => { for (const tell of seen.splice(0)) tell(); });
  };
  const OWN = "/w/memory/incoming-files/2026-11-15/101010_telegram_1_trip.mov";
  it("a video Tomo or the owner sent is a player in the message, read once it is near the view, in a box that is the same before and after", async () => {
    const come = watchBoxes();
    for (const [body, src, url] of [
      [`MEDIA:web:file:${"a".repeat(32)}:2048:clip.mp4`, `/api/v1/sessions/s1/video?sent=${"a".repeat(32)}#t=0.001`, `/api/v1/sessions/s1/outgoing/${"a".repeat(32)}`],
      [`[Sent a file: trip.mov (video/quicktime, 2 KB) saved to ${OWN}. Contents not attached to this message — open the path if you need them.]`, `/api/v1/sessions/s1/video?path=${encodeURIComponent(OWN)}#t=0.001`, `/api/v1/sessions/s1/file?path=${encodeURIComponent(OWN)}`],
    ] as const) {
      await render(createElement(MessageBody, { key: src, body, sessionId: "s1" }));
      expect(host.querySelector("[data-file-card]")).toBeNull();
      const box = host.querySelector("[data-message-video] > div")!;
      const before = box.className;
      expect(before).toContain("aspect-video");
      expect(host.querySelector("video")).toBeNull();
      await come();
      const video = host.querySelector("video")!;
      expect(video.getAttribute("src")).toBe(src);
      expect([video.controls, video.playsInline || video.hasAttribute("playsinline")]).toEqual([true, true]);
      expect(video.parentElement).toBe(box);
      expect(box.className).toBe(before);
      serve("bytes");
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      await act(async () => { host.querySelector<HTMLButtonElement>("[data-message-video] button")!.click(); await new Promise((r) => setTimeout(r, 10)); });
      expect(fetched.at(-1)).toEqual({ url, headers: { "x-tomo-request": "1" } });
    }
  });
  it("a video on its way holds the place it will have, with nothing to play or download yet", async () => {
    const file = { name: "trip.mov", size: "2 KB" };
    await render(createElement(OwnFileCard, { key: "sending", file, sessionId: "s1", sending: true }));
    const boxes = () => [...host.querySelectorAll("[data-message-video], [data-message-video] > div")].map((el) => el.className);
    const sending = boxes();
    expect(sending).toHaveLength(3);
    expect(host.querySelector("video, button, [data-file-card]")).toBeNull();
    await render(createElement(OwnFileCard, { key: "sent", file: { ...file, path: OWN }, sessionId: "s1" }));
    expect(boxes()).toEqual(sending);
    expect(host.querySelector("button")).not.toBeNull();
  });
  it("a video the browser cannot show becomes its file card", async () => {
    const come = watchBoxes();
    await render(createElement(MessageBody, { body: `MEDIA:web:file:${"a".repeat(32)}:2048:clip.mov`, sessionId: "s1" }));
    await come();
    await act(async () => { host.querySelector("video")!.dispatchEvent(new Event("error")); });
    expect(host.querySelector("video")).toBeNull();
    expect(host.querySelector("[data-file-card] button")!.getAttribute("aria-label")).toBe("Download clip.mov");
  });
});

describe("a video in a conversation that is hidden", () => {
  function Area({ hidden }: { hidden: boolean }) {
    const area = useRef<HTMLDivElement>(null);
    useQuietWhileHidden(area, hidden);
    return createElement("div", { ref: area }, createElement("video"));
  }
  /** The area with one video that plays, then hidden. */
  async function hide(before: (video: HTMLVideoElement) => void = () => {}) {
    await render(createElement(Area, { hidden: false }));
    const video = host.querySelector("video")!;
    let paused = false;
    Object.defineProperty(video, "paused", { get: () => paused });
    video.pause = () => { paused = true; };
    before(video);
    await render(createElement(Area, { hidden: true }));
    return { video, start: () => { paused = false; video.dispatchEvent(new Event("play")); } };
  }
  const outside = (key: "pictureInPictureElement" | "fullscreenElement", el: Element | null) => Object.defineProperty(document, key, { configurable: true, value: el });
  afterEach(() => { for (const key of ["pictureInPictureElement", "fullscreenElement"]) Reflect.deleteProperty(document, key); });
  it("pauses, and one that starts while it is hidden does too", async () => {
    const { video, start } = await hide();
    expect(video.paused).toBe(true);
    start();
    expect(video.paused).toBe(true);
    // Shown again, nothing starts it and nothing stops it.
    await render(createElement(Area, { hidden: false }));
    expect(video.paused).toBe(true);
    start();
    expect(video.paused).toBe(false);
  });
  it("plays on in picture in picture or full screen, until it is back in the hidden page", async () => {
    for (const [key, event] of [["pictureInPictureElement", "leavepictureinpicture"], ["fullscreenElement", "fullscreenchange"]] as const) {
      const { video } = await hide((el) => outside(key, el));
      expect(video.paused, key).toBe(false);
      outside(key, null);
      video.dispatchEvent(new Event(event));
      expect(video.paused, key).toBe(true);
      await render(createElement("div"));
    }
    const mode = (value: string) => (el: HTMLVideoElement) => Object.defineProperty(el, "webkitPresentationMode", { configurable: true, value });
    const { video } = await hide(mode("picture-in-picture"));
    expect(video.paused).toBe(false);
    mode("inline")(video);
    video.dispatchEvent(new Event("webkitpresentationmodechanged"));
    expect(video.paused).toBe(true);
  });
});
