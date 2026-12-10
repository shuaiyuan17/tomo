// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HomeScene } from "../src/home/scene.js";
import type { HomeStatus } from "../src/home/status.js";

const states: { fill?: number }[] = [];
const backdrops: string[] = [];
/** How many stages were made (one per mount, unless the handle changes). */
let made = 0;
vi.mock("../web/src/home/three/stage.js", () => ({
  HomeStage: class {
    constructor() { made++; }
    setState(state: { fill?: number }) { states.push(state); }
    setBackdrop(mode: string) { backdrops.push(mode); }
    setScene() {} resize() {} pause() {} resume() {} invalidate() {} dispose() {} isMoved() { return false; }
  },
}));
const { RoomView } = await import("../web/src/home/room-view.js");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
beforeEach(() => { states.length = 0; backdrops.length = 0; made = 0; root = createRoot(document.createElement("div")); });
afterEach(() => { act(() => root.unmount()); });

it("tells the stage when only how full Tomo's context is has changed, and not for nothing", () => {
  const now = Date.UTC(2026, 0, 2, 12);
  const scene = {} as HomeScene;
  const handle = { current: null };
  const base = { at: now, subagents: [], tasks: 0, working: false, compacting: false, cron: [], jobs: [] } as unknown as HomeStatus;
  const show = (fill: number) => act(() => root.render(createElement(RoomView, {
    scene, revision: "r", status: { ...base, fill }, now, label: "room", handle, onFailure: () => {},
  })));
  show(0.9);
  const before = states.length;
  show(0.9);
  expect(states).toHaveLength(before);
  show(0.2);
  expect(states.slice(before).map((s) => s.fill)).toEqual([0.2]);
});

it("hands the stage the theme's backdrop: the scene's, or a clear canvas over the page's light one", () => {
  const now = Date.UTC(2026, 0, 2, 12);
  const status = { at: now, subagents: [], tasks: 0, working: false, compacting: false, cron: [], jobs: [] } as unknown as HomeStatus;
  const show = (backdrop?: "scene" | "clear") => act(() => root.render(createElement(RoomView, {
    scene: {} as HomeScene, revision: "r", status, now, label: "room", handle: { current: null }, onFailure: () => {}, backdrop,
  })));
  show("clear");
  expect(backdrops.at(-1)).toBe("clear");
  show("scene");
  expect(backdrops.at(-1)).toBe("scene");
});

it("a theme switch on a live stage hands it the new backdrop, without making a new stage", () => {
  const now = Date.UTC(2026, 0, 2, 12);
  const status = { at: now, subagents: [], tasks: 0, working: false, compacting: false, cron: [], jobs: [] } as unknown as HomeStatus;
  const scene = {} as HomeScene;
  const handle = { current: null };
  const show = (backdrop: "scene" | "clear") => act(() => root.render(createElement(RoomView, {
    scene, revision: "r", status, now, label: "room", handle, onFailure: () => {}, backdrop,
  })));
  show("scene");
  expect(made).toBe(1);
  expect(backdrops.at(-1)).toBe("scene");
  const before = backdrops.length;
  show("clear");
  show("scene");
  expect(made).toBe(1);
  expect(backdrops.slice(before)).toEqual(["clear", "scene"]);
});
