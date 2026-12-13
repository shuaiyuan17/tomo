// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessageBody, messagePictures, swipeTurns } from "../web/src/message-body.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const id = (n: number) => String(n).repeat(32);
const sent = (n: number) => `/api/v1/sessions/s1/outgoing/${id(n)}`;
const render = (body: string) => act(async () => root.render(createElement(MessageBody, { body, sessionId: "s1" })));
const thumbnails = () => [...host.querySelectorAll<HTMLButtonElement>("button[aria-label='Open image']")];
const box = () => document.querySelector<HTMLElement>("[data-lightbox]");
// The picture shown: a leaving one (on its way out) is aria-hidden.
const shown = () => box()?.querySelector("img[data-current]")?.getAttribute("src");
const position = () => box()?.querySelector("[data-lightbox-position]")?.textContent;
const key = (k: string) => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: k, cancelable: true })); });
const button = (label: string) => box()?.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`) ?? null;
const swipe = (from: number, to: number) => act(async () => {
  box()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: from, clientY: 300, pointerType: "touch" }));
  box()!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: to, clientY: 305, pointerType: "touch" }));
  box()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});

describe("the image viewer pages through a message's pictures", () => {
  const FOUR = `Here:\nMEDIA:web:${id(1)}\nMEDIA:web:${id(2)}\nsome words between\nMEDIA:web:${id(3)}\nMEDIA:web:gone\nMEDIA:web:${id(4)}`;

  it("collects them in order, across words, without the gone ones", () => {
    expect(messagePictures([{ kind: "reply", text: FOUR }], "s1")).toEqual([sent(1), sent(2), sent(3), sent(4)]);
    expect(messagePictures([{ kind: "reply", text: "[Sent 2 images, saved to: /a/1.png, /a/2.png] hi" }], "s1"))
      .toEqual(["/api/v1/sessions/s1/media?path=%2Fa%2F1.png", "/api/v1/sessions/s1/media?path=%2Fa%2F2.png"]);
  });

  it("requests a preview, with a one-shot fallback to the full image for an older server", async () => {
    await render(`MEDIA:web:${id(1)}`);
    const image = thumbnails()[0].querySelector("img")!;
    expect(image.getAttribute("src")).toBe(sent(1) + "?preview=560");
    await act(async () => { image.dispatchEvent(new Event("error")); });
    expect(image.getAttribute("src")).toBe(sent(1));
    await act(async () => { image.dispatchEvent(new Event("error")); });
    expect(thumbnails()).toHaveLength(0);
  });

  it("opens at the one clicked, says where it is, and turns with the arrow keys; the ends are ends", async () => {
    await render(FOUR);
    await act(async () => thumbnails()[1].click());
    expect(shown()).toBe(sent(2));
    expect(position()).toBe("2 / 4");
    await key("ArrowRight");
    expect(shown()).toBe(sent(3));
    await key("ArrowRight");
    await key("ArrowRight");
    expect(shown()).toBe(sent(4));
    expect(position()).toBe("4 / 4");
    expect(button("Next image")).toBeNull();
    await key("ArrowLeft"); await key("ArrowLeft"); await key("ArrowLeft"); await key("ArrowLeft");
    expect(shown()).toBe(sent(1));
    expect(button("Previous image")).toBeNull();
  });

  it("turns with the side buttons, which do not close it", async () => {
    await render(FOUR);
    await act(async () => thumbnails()[0].click());
    await act(async () => button("Next image")!.click());
    expect(shown()).toBe(sent(2));
    await act(async () => button("Previous image")!.click());
    expect(shown()).toBe(sent(1));
    expect(box()?.dataset.state).toBe("open");
  });

  it("turns with a swipe sideways, which does not close it; a tap still closes", async () => {
    await render(FOUR);
    await act(async () => thumbnails()[1].click());
    await swipe(300, 120);
    expect(shown()).toBe(sent(3));
    await swipe(100, 300);
    expect(shown()).toBe(sent(2));
    expect(box()?.dataset.state).toBe("open");
    await act(async () => box()!.click());
    expect(box()?.dataset.state).toBe("closed");
  });

  it("a mouse drag pages too (not only a finger), and a drag that springs back is not a tap to close", async () => {
    await render(FOUR);
    await act(async () => thumbnails()[1].click());
    // At `t` ms: a real pointer's moves come a frame or more apart.
    const press = (type: string, x: number, t: number) => {
      const event = new PointerEvent(type, { bubbles: true, clientX: x, clientY: 300, pointerType: "mouse", button: 0, pointerId: 1 });
      Object.defineProperty(event, "timeStamp", { value: t });
      box()!.dispatchEvent(event);
    };
    await act(async () => { press("pointerdown", 400, 0); press("pointermove", 300, 16); press("pointermove", 200, 32); press("pointerup", 200, 40); box()!.click(); });
    expect(shown()).toBe(sent(3));
    expect(box()?.dataset.state).toBe("open");
    // Short of a page turn and slow: it springs back, and the click it ends in does not close the viewer.
    await act(async () => { press("pointerdown", 400, 1_000); press("pointermove", 390, 1_100); press("pointermove", 380, 1_200); press("pointerup", 380, 1_210); box()!.click(); });
    expect(shown()).toBe(sent(3));
    expect(box()?.dataset.state).toBe("open");
  });

  it("a swipe turns the page when it went far enough sideways, or was flicked fast the same way", () => {
    expect(swipeTurns(-60, 5, 0)).toBe(true);
    expect(swipeTurns(-30, 5, 0)).toBe(false);
    expect(swipeTurns(-30, 5, -900)).toBe(true);
    expect(swipeTurns(-30, 5, 900)).toBe(false);
    expect(swipeTurns(-8, 0, -2000)).toBe(false);
    expect(swipeTurns(-60, 80, -900)).toBe(false);
  });

  it("a swipe that ends in no click does not swallow the next tap", async () => {
    await render(FOUR);
    await act(async () => thumbnails()[1].click());
    await act(async () => {
      box()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 300, clientY: 300, pointerType: "touch" }));
      box()!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 100, clientY: 300, pointerType: "touch" }));
    });
    expect(shown()).toBe(sent(3));
    await act(async () => {
      box()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 200, clientY: 300, pointerType: "touch" }));
      box()!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 200, clientY: 300, pointerType: "touch" }));
      box()!.click();
    });
    expect(box()?.dataset.state).toBe("closed");
  });

  it("a drag that starts on a button is that button's, not a swipe", async () => {
    await render(FOUR);
    await act(async () => thumbnails()[1].click());
    const drag = async (el: Element, before: string) => {
      await act(async () => {
        el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 300, clientY: 300, pointerType: "touch" }));
        el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 100, clientY: 300, pointerType: "touch" }));
      });
      expect(shown()).toBe(before);
      await act(async () => (el as HTMLElement).click());
    };
    await drag(button("Next image")!, sent(2));
    expect(shown()).toBe(sent(3));
    await drag(button("Close image")!, sent(3));
    expect(box()?.dataset.state).toBe("closed");
  });

  it("reaching the last with the Next button keeps focus in the viewer", async () => {
    await render(FOUR);
    await act(async () => thumbnails()[2].click());
    const next = button("Next image")!;
    next.focus();
    await act(async () => next.click());
    expect(button("Next image")).toBeNull();
    expect(box()!.contains(document.activeElement)).toBe(true);
  });

  it("one picture alone looks as it always did: no position, no buttons, the keys do nothing", async () => {
    await render(`One:\nMEDIA:web:${id(5)}`);
    await act(async () => thumbnails()[0].click());
    expect(shown()).toBe(sent(5));
    expect(position()).toBeUndefined();
    expect(button("Next image")).toBeNull();
    expect(button("Previous image")).toBeNull();
    await key("ArrowRight");
    expect(shown()).toBe(sent(5));
  });
});

describe("the image viewer on a phone with a notch or rounded corners", () => {
  it("keeps its controls inside the safe area (the app draws under the status bar: viewport-fit=cover)", async () => {
    await render(`MEDIA:web:${id(1)}\nMEDIA:web:${id(2)}`);
    await act(async () => thumbnails()[1]!.click());
    const classes = (label: string) => button(label)!.className;
    expect(classes("Close image")).toMatch(/top-\[max\([^\]]*env\(safe-area-inset-top\)\)\]/);
    expect(classes("Close image")).toMatch(/right-\[max\([^\]]*env\(safe-area-inset-right\)\)\]/);
    expect(classes("Previous image")).toMatch(/left-\[max\([^\]]*env\(safe-area-inset-left\)\)\]/);
    expect(box()!.querySelector("[data-lightbox-position]")!.className).toContain("env(safe-area-inset-top)");
  });
});
