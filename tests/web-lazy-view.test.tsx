// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement, Suspense, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { chunk, ChunkLoadError, type ServerBuild } from "../web/src/chunk.js";
import { ChunkBoundary } from "../web/src/chunk-boundary.js";
import { lazyView } from "../web/src/lazy-view.js";

/** A lazy view whose chunk is here opens at once; one whose chunk is not keeps the placeholder, the retries and the note (web/src/chunk-boundary.tsx). */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../web/src/safe-reload.js", () => ({ reloadNow: vi.fn(), reloadWhenSafe: vi.fn(async (_left: unknown, _shown: unknown, held: () => void) => { held(); }) }));

let mounts = 0;
const View = ({ text }: { text: string }) => { useState(() => { mounts++; }); return createElement("p", null, text); };
const deps = (build: ServerBuild) => ({ build: async () => build, sleep: async () => {} });
const waiting = vi.fn(() => null);
let root: Root, host: HTMLElement;
beforeEach(() => { mounts = 0; waiting.mockClear(); host = document.createElement("div"); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); });
const show = (Lazy: ReturnType<typeof lazyView<{ View: typeof View }, typeof View>>, text = "here") =>
  root.render(createElement(Suspense, { fallback: createElement(waiting) }, createElement(Lazy, { text })));

it("a chunk that has arrived is rendered in the first pass, with no placeholder", async () => {
  const load = chunk(async () => ({ View }));
  const Lazy = lazyView(load, (m) => m.View);
  await load();
  act(() => show(Lazy));
  expect(host.textContent).toBe("here");
  expect(waiting).not.toHaveBeenCalled();
});

it("one still on its way shows the placeholder, then the view, and keeps it mounted from then on", async () => {
  let arrive!: (module: { View: typeof View }) => void;
  const load = chunk(() => new Promise<{ View: typeof View }>((done) => { arrive = done; }));
  const Lazy = lazyView(load, (m) => m.View);
  act(() => show(Lazy));
  expect(waiting).toHaveBeenCalled();
  expect(host.textContent).toBe("");
  await act(async () => { arrive({ View }); await load().catch(() => {}); });
  await vi.waitFor(() => expect(host.textContent).toBe("here"));
  const before = mounts;
  act(() => show(Lazy, "again"));
  expect(host.textContent).toBe("again");
  expect(mounts).toBe(before);
});

it("one that failed ahead of time is not taken for arrived: opening it tries again", async () => {
  let tries = 0;
  const load = chunk(async () => { if (++tries <= 2) throw new TypeError("import failed"); return { View }; }, deps("other"));
  await expect(load()).rejects.toBeInstanceOf(ChunkLoadError);
  expect(load.loaded()).toBeUndefined();
  const Lazy = lazyView(load, (m) => m.View);
  await act(async () => show(Lazy));
  await vi.waitFor(() => expect(host.textContent).toBe("here"));
  expect(tries).toBe(3);
});

it("one another build no longer has still ends in the boundary's note", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const Lazy = lazyView(chunk<{ View: typeof View }>(async () => { throw new TypeError("import failed"); }, deps("other")), (m) => m.View);
  await act(async () => root.render(createElement(ChunkBoundary, { what: "The Study", children: createElement(Lazy, { text: "here" }) })));
  await vi.waitFor(() => expect(host.querySelector("[role=note] button")).not.toBeNull());
  expect(host.textContent).not.toContain("here");
  errors.mockRestore();
});
