// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessageBody, SentFileCard } from "../web/src/message-body.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response("hello"));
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

const overlays = {
  "the image view": createElement(MessageBody, { body: "MEDIA:web:0f0e0d0c0b0a49088706050403020100", sessionId: "s1" }),
  "a file preview": createElement(SentFileCard, { file: { id: "f1", name: "notes.txt", size: 5 }, sessionId: "s1" }),
};

describe.each(Object.entries(overlays))("%s", (_name, element) => {
  it("takes focus on every opening, the first too, and hands it back on closing", async () => {
    await act(async () => root.render(element));
    const trigger = host.querySelector<HTMLButtonElement>("button")!;
    // The image view is on <body>, not in the message (message-body.tsx).
    const dialog = () => document.querySelector("[role=dialog]");
    const open = async () => { trigger.focus(); await act(async () => trigger.click()); };
    const escape = () => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });

    await open();
    expect(dialog()).not.toBeNull();
    expect(document.activeElement).toBe(dialog()!.querySelector("button"));
    await escape();
    expect(document.activeElement).toBe(trigger);

    // Again while the first one is still on its way out.
    expect(dialog()).not.toBeNull();
    await open();
    expect(document.activeElement).toBe(dialog()!.querySelector("button"));
    await escape();
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

it("a file preview closed while it loads stays closed when the file arrives", async () => {
  let arrive!: (response: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { arrive = resolve; }));
  await act(async () => root.render(overlays["a file preview"]));
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
  await act(async () => { vi.advanceTimersByTime(200); });
  await act(async () => { arrive(new Response("hello")); await vi.advanceTimersByTimeAsync(50); });
  expect(host.querySelector("[role=dialog]")).toBeNull();
});
