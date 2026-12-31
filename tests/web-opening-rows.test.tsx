// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useOpeningRows } from "../web/src/use-opening-rows.js";

it("mounts the latest rows first, keeps incoming rows, and reveals a quote without waiting for idle", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let idle!: () => void;
  vi.stubGlobal("requestIdleCallback", (fn: () => void) => { idle = fn; return 1; });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  const host = document.createElement("div");
  const root = createRoot(host);
  function Probe({ scope, count, reveal }: { scope: string; count: number; reveal: boolean }) {
    const rows = Array.from({ length: count }, (_, i) => ({ kind: "live" as const, id: String(i), key: String(i) }));
    return String(useOpeningRows(scope, true, rows, reveal));
  }
  const render = (scope: string, count: number, reveal = false) => act(() => root.render(createElement(Probe, { scope, count, reveal })));
  try {
    render("a", 100);
    expect(host.textContent).toBe("70");
    render("a", 101);
    expect(host.textContent).toBe("70");
    act(idle);
    expect(host.textContent).toBe("40");
    render("a", 101, true);
    expect(host.textContent).toBe("0");
    render("a", 101);
    expect(host.textContent).toBe("0");
    render("b", 42);
    expect(host.textContent).toBe("12");
    act(idle);
    expect(host.textContent).toBe("0");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
