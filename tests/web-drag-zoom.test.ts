import { describe, expect, it } from "vitest";
import { dragDismisses, dragFade } from "../web/src/drag-dismiss.js";
import { clampZoom, zoomAt } from "../web/src/message-body.js";

describe("dragDismisses", () => {
  it("closes past the distance, or on a quick flick down past the small one", () => {
    expect(dragDismisses(0, 110, 0)).toBe(true);
    expect(dragDismisses(0, 109, 0)).toBe(false);
    expect(dragDismisses(0, 24, 700)).toBe(true);
    expect(dragDismisses(0, 23, 5000)).toBe(false);
    expect(dragDismisses(0, 60, 699)).toBe(false);
  });
  it("never upward, nor more sideways than down", () => {
    expect(dragDismisses(0, -300, 2000)).toBe(false);
    expect(dragDismisses(200, 150, 2000)).toBe(false);
    expect(dragDismisses(-120, 150, 0)).toBe(true);
  });
});

describe("dragFade", () => {
  it("fades the backdrop with the drag, never fully out", () => {
    expect(dragFade(0)).toBe(1);
    expect(dragFade(-50)).toBe(1);
    expect(dragFade(100)).toBeLessThan(1);
    expect(dragFade(100_000)).toBe(0.25);
  });
});

describe("zoom", () => {
  const box = { width: 400, height: 300 };
  it("keeps the scale between fit and the most, and the pan within the picture", () => {
    expect(clampZoom({ scale: 0.5, x: 30, y: 30 }, box)).toEqual({ scale: 1, x: 0, y: 0 });
    expect(clampZoom({ scale: 9, x: 0, y: 0 }, box).scale).toBe(5);
    // At 2x the picture overhangs half its size: 200 px across, 150 down.
    expect(clampZoom({ scale: 2, x: 999, y: -999 }, box)).toEqual({ scale: 2, x: 200, y: -150 });
    expect(clampZoom({ scale: 2, x: 50, y: 20 }, box)).toEqual({ scale: 2, x: 50, y: 20 });
  });
  it("zooms about the point, which stays where it was on screen", () => {
    const start = { scale: 1, x: 0, y: 0 };
    const zoomed = zoomAt(start, 2.5, 100, -40);
    // A point at stage offset p shows at x + p * scale; the pointer's point is the same before and after.
    const before = (100 - start.x) / start.scale, after = (100 - zoomed.x) / zoomed.scale;
    expect(after).toBeCloseTo(before);
    expect((-40 - zoomed.y) / zoomed.scale).toBeCloseTo((-40 - start.y) / start.scale);
    expect(zoomAt(start, 2, 0, 0)).toEqual({ scale: 2, x: 0, y: 0 });
  });
});
