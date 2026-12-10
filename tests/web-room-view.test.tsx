// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HomeScene } from "../src/home/scene.js";
import type { HomeStatus } from "../src/home/status.js";

const states: { fill?: number }[] = [];
const backdrops: string[] = [];
vi.mock("../web/src/home/three/stage.js", () => ({
  HomeStage: class {
    setState(state: { fill?: number }) { states.push(state); }
    setBackdrop(mode: string) { backdrops.push(mode); }
    setScene() {} resize() {} pause() {} resume() {} invalidate() {} dispose() {} isMoved() { return false; }
  },
}));
const { RoomView } = await import("../web/src/home/room-view.js");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
beforeEach(() => { states.length = 0; backdrops.length = 0; root = createRoot(document.createElement("div")); });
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
