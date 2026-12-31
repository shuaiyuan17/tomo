// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { frameSelection } from "../web/src/frame-selection.js";
import { cutQuote, SHELF_QUOTE_MAX } from "../src/shelf/quote.js";
import { formatShelfMarker } from "../src/shelf/ask.js";
import { splitAttachments } from "../web/src/attachments.js";
import { SelectionArea } from "../web/src/selection-area.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const rect = { left: 10, top: 80, right: 90, bottom: 100 };
const said = (over: Record<string, unknown> = {}) => ({ type: "tomo-shelf-selection", text: "Water at dusk.", rect, ...over });

describe("what a page's frame may say is selected", () => {
  it("is plain text of a bounded length at a place; anything else is not heard", () => {
    expect(frameSelection(said({ html: "<b>x</b>", path: "/etc/passwd" }))).toEqual({ text: "Water at dusk.", rect });
    expect(frameSelection(said({ text: "  " }))).toBeNull();
    for (const data of [null, "tomo-shelf-selection", 7, [], said({ type: "other" }), said({ text: { toString: () => "x" } }), said({ text: "x".repeat(SHELF_QUOTE_MAX + 2) }),
      said({ rect: undefined }), said({ rect: { ...rect, left: "10" } }), said({ rect: { ...rect, top: NaN } }), said({ rect: { ...rect, right: Infinity } }), said({ rect: { ...rect, bottom: 1e9 } })]) {
      expect(frameSelection(data), JSON.stringify(data)).toBeUndefined();
    }
  });
});

describe("the passage as it is sent", () => {
  it("is cut at the limit, never through a character, and says so", () => {
    expect(cutQuote("  as it is \n")).toBe("as it is");
    expect(cutQuote("x".repeat(SHELF_QUOTE_MAX))).toHaveLength(SHELF_QUOTE_MAX);
    const long = cutQuote("x".repeat(SHELF_QUOTE_MAX - 2) + "🌱🌱");
    expect(long).toBe(`${"x".repeat(SHELF_QUOTE_MAX - 2)}…`);
  });

  it("comes back from the transcript as it was selected, on its file's card", () => {
    const marker = (absolute?: string) => formatShelfMarker({ path: "Trip/a.md", title: "A", quote: 'Say "yes" [now] <b>' }, absolute);
    for (const text of [marker("/w/shelf/Trip/a.md"), marker()]) {
      expect(splitAttachments(`${text} why?`)).toEqual([{ kind: "shelf", path: "Trip/a.md", title: "A", quote: 'Say "yes" [now] <b>' }, { kind: "text", text: "why?" }]);
    }
  });
});

describe("the button a selection in a page brings up", () => {
  let host: HTMLElement;
  let root: Root;
  let asked: string[];
  const button = () => host.querySelector<HTMLButtonElement>("[data-selection-ask]");
  const send = async (data: unknown, source: unknown) => {
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("message"), { data, source }));
      await new Promise((done) => requestAnimationFrame(done));
    });
  };
  const frame = () => host.querySelector("iframe")!.contentWindow;
  beforeEach(async () => {
    asked = [];
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root.render(createElement(SelectionArea, { label: "Chat about this", act: (text: string) => { asked.push(text); }, children: createElement("iframe") })));
    Object.defineProperty(host.querySelector("iframe")!, "contentWindow", { value: { name: "the page" } });
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("is there only while something is selected, and hands over the words on a press alone", async () => {
    expect(button()).toBeNull();
    await send(said(), frame());
    expect(button()!.closest("iframe")).toBeNull();
    expect(asked).toEqual([]);
    await act(async () => { button()!.click(); });
    expect(asked).toEqual(["Water at dusk."]);
    await send(said({ text: "" }), frame());
    expect(button()).toBeNull();
  });

  it("does not come up for a message from any window but that frame", async () => {
    for (const source of [window, null, undefined, { name: "the page" }]) await send(said(), source);
    expect(button()).toBeNull();
  });
});
