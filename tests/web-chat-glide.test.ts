import { describe, expect, it } from "vitest";
import { glideAt, glideFrom, glideMs, glideSteps, wayOf } from "../web/src/chat-glide.js";
import { dropSentPreviews, keepSentPictures, sentPictures, thumbSize } from "../web/src/sent-pictures.js";

/** The chat's glide (web/src/chat-glide.ts): the arithmetic. What it looks like on a page: tests/e2e/chat-glide.e2e.ts. */

describe("a glide", () => {
  it("starts where the list was, ends in its place, and never passes it or turns back", () => {
    for (const x of [92, -42, 895, 3]) {
      const steps = glideSteps(glideFrom(x, 0));
      expect(steps[0]).toBe(x);
      expect(steps.at(-1)).toBe(0);
      for (let i = 1; i < steps.length; i++) {
        expect(Math.abs(steps[i]!)).toBeLessThanOrEqual(Math.abs(steps[i - 1]!));
        expect(steps[i]! * x).toBeGreaterThanOrEqual(0);
      }
      expect(glideMs(steps)).toBeLessThan(800);
    }
  });

  it("taken over mid-way, carries on from the place and the speed it had", () => {
    const first = glideFrom(90, 0), at = glideAt(first, 0.08);
    expect(at.x).toBeGreaterThan(0);
    expect(at.v).toBeLessThan(0);
    // Another message, 60px tall, comes now: 60 further to go, at the same speed.
    const second = glideFrom(at.x + 60, at.v);
    expect(second).toEqual({ x: at.x + 60, v: at.v });
    const dt = 0.001, next = glideAt(second, dt);
    expect((next.x - second.x) / dt).toBeCloseTo(at.v, -2);
  });

  it("a change the other way does not fling it past its place", () => {
    const at = glideAt(glideFrom(400, 0), 0.05);
    for (const x of [12, -12]) {
      const steps = glideSteps(glideFrom(x, at.v));
      for (const y of steps) expect(y * x).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("which way a row comes", () => {
  it("as it was itself; new at the end, with the last one there was; from above the view, with the first; between two, none", () => {
    // From the last row up, as the list is read.
    const known = new Map([["mine", 0], ["b", 80], ["a", 80]]);
    expect(wayOf(["newest", "mine", "between", "b", "a", "above"], known)).toEqual([0, 0, null, 80, 80, 80]);
    expect(wayOf(["all", "new"], known)).toEqual([0, 0]);
    expect(wayOf(["x"], new Map())).toEqual([null]);
  });
});

describe("the pictures just sent", () => {
  it("keep the size their thumbnail shows at, in the order sent; the local copy goes, the size stays", () => {
    expect(thumbSize(320, 220)).toEqual({ width: 280, height: 193 });
    expect(thumbSize(200, 900)).toEqual({ width: 62, height: 280 });
    expect(thumbSize(40, 30)).toEqual({ width: 40, height: 30 });
    expect(thumbSize(0, 0)).toBeUndefined();
    keepSentPictures("r1", [{ preview: "blob:a", natural: { width: 320, height: 220 } }, { preview: "blob:b" }]);
    expect(sentPictures("r1")).toEqual([{ width: 280, height: 193, preview: "blob:a" }, undefined]);
    dropSentPreviews("r1");
    expect(sentPictures("r1")).toEqual([{ width: 280, height: 193 }, undefined]);
    expect(sentPictures(undefined)).toBeUndefined();
  });
});
