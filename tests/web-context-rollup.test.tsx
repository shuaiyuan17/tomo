// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebContext } from "../src/web/protocol.js";
import { ContextView } from "../web/src/context-page.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const block = (tag: string, level: string, content: string, truncated = false) => ({ tag, level, timestamp: "2026-11-13T09:00:00.000Z", eventsSummarized: 184, content, truncated });
const reading: WebContext = { used: 1_000, max: 200_000, estimated: false, recordedAt: null, breakdown: [], analysisStatus: "unavailable", analysis: null, summariesTruncated: false,
  summaries: [block("daily 2026-11-12", "daily", "Planned the garden."), block("weekly 2026-W45", "weekly", "Built the trellis.", true)] };

describe("a rollup block on the Context page", () => {
  let root: Root, host: HTMLElement;
  beforeEach(() => { host = document.body.appendChild(document.createElement("div")); host.id = "root"; root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

  it("opens its summary to read, titled by its period, and closes with Escape", async () => {
    await act(async () => { root.render(createElement(ContextView, { value: reading, title: "Owner conversation" })); });
    const rows = [...host.querySelectorAll<HTMLButtonElement>("[data-rollup]")];
    expect(rows.map((row) => row.dataset.rollup)).toEqual(["daily 2026-11-12", "weekly 2026-W45"]);
    expect(dialog()).toBeNull();
    expect(host.textContent).not.toContain("Built the trellis.");

    await act(async () => { rows[1]!.click(); });
    expect(dialog()!.querySelector("[data-slot=dialog-title]")!.textContent).toBe("Nov 2 – Nov 8, 2026");
    const text = dialog()!.textContent!;
    for (const part of ["weekly", "184 events", "Built the trellis.", "Preview shortened."]) expect(text).toContain(part);
    expect(text).not.toContain("Planned the garden.");
    // The page under a reading dialog is out of reach until it closes.
    expect(host.hasAttribute("inert")).toBe(true);

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.hasAttribute("inert")).toBe(false);
  });
});
