// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UserMessage } from "../web/src/user-message.js";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
let root: Root, host: HTMLElement;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

async function pieces(body: string): Promise<{ last: string | null; above: string | null }> {
  await act(async () => root.render(createElement(UserMessage, { side: "right", body, sessionId: "s1",
    children: (above, last) => createElement("div", null, createElement("div", { id: "above" }, above), createElement("div", { id: "last" }, last)) })));
  return { last: host.querySelector("#last img")?.tagName ?? host.querySelector("#last")!.textContent, above: host.querySelector("#above img")?.tagName ?? null };
}

it("a picture sent over iMessage without words is the picture alone: its placeholder gets no bubble", async () => {
  expect(await pieces("[Sent an image, saved to: /m/a.png] \uFFFC")).toEqual({ last: "IMG", above: null });
  expect(await pieces("[Sent an image, saved to: /m/a.png] \uFFFClook")).toEqual({ last: "look", above: "IMG" });
});
