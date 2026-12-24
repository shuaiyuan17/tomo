// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inputModality, trackInputModality } from "../web/src/input-modality.js";

let stop: () => void;
beforeEach(() => { document.documentElement.removeAttribute("data-input"); stop = trackInputModality(document); });
afterEach(() => stop());

const key = (k: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
const press = () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));

describe("input modality", () => {
  it("is unknown until the first key or press, then follows the last one", () => {
    expect(inputModality()).toBeUndefined();
    press();
    expect(document.documentElement.getAttribute("data-input")).toBe("pointer");
    key("Tab");
    expect(inputModality()).toBe("keyboard");
    press();
    expect(inputModality()).toBe("pointer");
    key("Escape");
    expect(inputModality()).toBe("keyboard");
  });

  it("a modifier pressed alone (⌘ or Shift for a screenshot) is not using the keyboard", () => {
    press();
    for (const k of ["Meta", "Shift", "Control", "Alt", "CapsLock"]) key(k);
    expect(inputModality()).toBe("pointer");
  });

  it("hears a press a handler stops from bubbling (capture phase), and stops listening when asked", () => {
    const stopper = (e: Event) => e.stopPropagation();
    document.body.addEventListener("pointerdown", stopper);
    press();
    expect(inputModality()).toBe("pointer");
    document.body.removeEventListener("pointerdown", stopper);
    stop();
    key("Tab");
    expect(inputModality()).toBe("pointer");
  });

  it("says what kind of pointer was last over the page, before it presses", () => {
    const over = (pointerType: string, type = "pointerover") => { document.body.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType })); return document.documentElement.getAttribute("data-pointer"); };
    expect(over("mouse")).toBe("mouse");
    expect(over("touch", "pointerdown")).toBe("touch");
    expect(over("pen")).toBe("pen");
    stop();
    expect(over("mouse")).toBe("pen");
  });

  it("listens for touchstart, passively, so iOS Safari applies :active (the press styles) to what a finger is on", () => {
    const calls: Array<[string, AddEventListenerOptions | boolean | undefined]> = [];
    const doc = { documentElement: document.createElement("html"), addEventListener: (type: string, _: unknown, options?: AddEventListenerOptions | boolean) => calls.push([type, options]), removeEventListener: () => {} } as unknown as Document;
    trackInputModality(doc)();
    const touch = calls.find(([type]) => type === "touchstart");
    expect(touch?.[1]).toMatchObject({ passive: true });
  });
});
