// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const calls: { path: string; resolve: (value: unknown) => void }[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => new Promise((resolve) => { calls.push({ path, resolve }); }),
}));
const { useResource } = await import("../web/src/study-data.js");
type R = ReturnType<typeof useResource<{ total: number }>>[0];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
const seen: R[] = [];
function Probe({ path, reload }: { path: string | null; reload: number }) { seen.push(useResource<{ total: number }>(path, reload)[0]); return null; }
const render = (path: string | null, reload = 0) => act(() => root.render(createElement(Probe, { path, reload })));
beforeEach(() => { calls.length = 0; seen.length = 0; host = document.createElement("div"); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); });

describe("useResource: a result belongs to the path it was read from", () => {
  it("switching to another path (7 days → 30 days) never shows the old path's value", async () => {
    render("/cost?days=7");
    await act(async () => calls[0].resolve({ total: 7 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 7 } });
    seen.length = 0;
    render("/cost?days=30");
    // Every render since the switch: loading until the 30-day figures land.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.state === "loading")).toBe(true);
    await act(async () => calls[1].resolve({ total: 30 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 30 } });
  });

  it("refreshing the same path keeps its value until the new one lands", async () => {
    render("/cost?days=7");
    await act(async () => calls[0].resolve({ total: 7 }));
    seen.length = 0;
    render("/cost?days=7", 1);
    expect(calls).toHaveLength(2);
    expect(seen.every((r) => r.state === "ready" && (r.value as { total: number }).total === 7)).toBe(true);
    await act(async () => calls[1].resolve({ total: 8 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 8 } });
  });

  it("a late answer for the previous path is not shown under the new one", async () => {
    render("/memory/file?path=a");
    render("/memory/file?path=b");
    await act(async () => calls[0].resolve({ total: 1 }));
    expect(seen.at(-1)).toEqual({ state: "loading" });
    await act(async () => calls[1].resolve({ total: 2 }));
    expect(seen.at(-1)).toEqual({ state: "ready", value: { total: 2 } });
  });
});
